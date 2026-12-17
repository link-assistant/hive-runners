"""Track managed job containers and collect only their abandoned resources."""
import fcntl
import json
import os
from pathlib import Path
import threading
import re
import stat
import subprocess
import sys
import time
from datetime import datetime
import importlib.util

adapter_spec = importlib.util.spec_from_file_location('gitlab_operations', Path(__file__).with_name('gitlab-operations.py'))
gitlab_operations = importlib.util.module_from_spec(adapter_spec)
adapter_spec.loader.exec_module(gitlab_operations)

LABEL = "hive-runners.net/"
ROOT = Path("/var/lib/hive-runners")
CGROUP = Path("/sys/fs/cgroup")
METRICS = Path("/var/lib/node_exporter/textfile_collector/hive-runners-jobs.prom")
RECORDS = ROOT / "jobs"
JOB_PATH = re.compile(r"/var/lib/hive-runners/(?:work/[a-z0-9.-]+|static/[a-z0-9-]+/work)/\.hive-job")
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
REPO = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
JOB = re.compile(r"[A-Za-z0-9_.-]+")
RETENTION_SECONDS = 86400 * 7
MAX_RECORDS = 10000


def docker(*args):
    return subprocess.check_output(["/usr/bin/docker", *args], text=True, timeout=15)


def inspect(kind, ids):
    for start in range(0, len(ids), 50):
        batch = ids[start:start + 50]
        process = subprocess.run(
            ["/usr/bin/docker", kind, "inspect", *batch], text=True, capture_output=True, timeout=15,
        )
        # Docker still returns surviving objects when another vanished during inspection.
        if process.stdout.strip():
            yield from json.loads(process.stdout)
        elif process.returncode and not all(
            "No such" in line for line in process.stderr.splitlines() if line.strip()
        ):
            raise RuntimeError(f"Docker {kind} inspect failed: {process.stderr.strip()}")


def managed(kind):
    args = ["ls", "--quiet", "--filter", f"label={LABEL}owner"]
    if kind == "container":
        args += ["--all", "--no-trunc"]
    ids = set(docker(kind, *args).split())
    if kind in ('container', 'network'):
        label = 'hive-runners.net/gitlab-origin' if kind == 'container' else 'com.gitlab.gitlab-runner.managed=true'
        native = [arg if arg != f'label={LABEL}owner' else f'label={label}' for arg in args]
        ids.update(docker(kind, *native).split())
    return inspect(kind, sorted(ids))


def owner_state(labels):
    owner = labels.get(LABEL + "owner", "")
    path = labels.get(LABEL + "job-state", "")
    if UUID.fullmatch(owner) and JOB_PATH.fullmatch(path):
        return owner, Path(path)
    return None, None


def open_regular(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    if not stat.S_ISREG(os.fstat(descriptor).st_mode):
        os.close(descriptor)
        raise OSError("Expected a regular file")
    return os.fdopen(descriptor)


def static_worker_active(state):
    slot = state.parent.parent.name
    cgroup = subprocess.check_output(
        ["systemctl", "show", "-p", "ControlGroup", "--value", f"hive-static-{slot}.service"],
        text=True, timeout=5,
    ).strip()
    if not cgroup.startswith("/"):
        return True
    members = CGROUP / cgroup.lstrip("/") / "cgroup.procs"
    for pid in members.read_text().split():
        try:
            if Path(os.readlink(f"/proc/{pid}/exe").removesuffix(" (deleted)")).name == "Runner.Worker":
                return True
        except FileNotFoundError:
            continue
    return False


def docker_binding_active(labels):
    if 'com.gitlab.gitlab-runner.job.url' in labels:
        return gitlab_operations.binding_active(labels, RECORDS)
    owner, state = owner_state(labels)
    if not owner:
        return True
    # Replacements never reuse a job UUID. Refuse paths that were redirected.
    if state.parent != state.parent.resolve():
        return True
    try:
        with open_regular(state.parent / ".hive-live") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return False
            except BlockingIOError:
                with open_regular(state) as job:
                    current = job.read(37).split(" ", 1)[0]
                if not UUID.fullmatch(current):
                    return True
                if current != owner:
                    return False
                if state.parent.parent.parent == ROOT / "static":
                    return static_worker_active(state)
                return True
    except FileNotFoundError:
        # Managed resources can outlive a removed runner workspace.
        return state.parent.exists()
    except (OSError, subprocess.SubprocessError):
        return True


def cleanup(kinds):
    for kind in kinds:
        for record in managed(kind):
            labels = record.get("Config", {}).get("Labels") if kind == "container" else record.get("Labels")
            created = record.get("CreatedAt") or record.get("Created")
            if not labels or not created:
                continue
            age = time.time() - datetime.fromisoformat(created.replace("Z", "+00:00")).timestamp()
            if age < (3600 if kind == "volume" else 900) or docker_binding_active(labels):
                continue
            resource = record.get("Id") or record["Name"]
            arguments = ["rm", "--force"] if kind == "container" else ["rm"]
            try:
                docker(kind, *arguments, resource)
                print(f"Removed orphan {kind} {resource}", flush=True)
            except subprocess.CalledProcessError:
                # The engine refuses removal of a network or volume still in use.
                continue


def cgroup_counts(container):
    pid = container["State"].get("Pid", 0)
    if not pid:
        return 0, 0
    try:
        path = Path(f"/proc/{pid}/cgroup").read_text()
        relative = next(line[4:] for line in path.splitlines() if line.startswith("0::/"))
        if ".." in Path(relative).parts:
            return 0, 0
        group = CGROUP / relative
        stat = dict(line.split() for line in (group / "memory.stat").read_text().splitlines())
        events = dict(line.split() for line in (group / "memory.events").read_text().splitlines())
        return int(stat["anon"]), int(events.get("oom_kill", "0"))
    except (FileNotFoundError, ProcessLookupError, StopIteration, KeyError):
        return 0, 0


def record_job(labels):
    if 'com.gitlab.gitlab-runner.job.url' in labels:
        return gitlab_operations.record_job(labels)
    owner, _ = owner_state(labels)
    fields = {field: labels.get(LABEL + field, "") for field in ("repository", "run", "attempt", "job", "runner")}
    if not owner or not REPO.fullmatch(fields["repository"]):
        return None
    if not (fields["run"].isdigit() and fields["attempt"].isdigit() and
            JOB.fullmatch(fields["job"]) and JOB.fullmatch(fields["runner"])):
        return None
    return {"owner": owner, **fields, "peakAnonBytes": 0, "oomKill": 0, "infrastructureOom": False}


def save(record):
    path = RECORDS / (record["owner"] + ".json")
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(record) + "\n")
    temporary.replace(path)


def record_oom(record, container_id, count, infra, at=None):
    counts = record.setdefault("oomByContainer", {})
    counts[container_id] = max(counts.get(container_id, 0), count)
    record["oomKill"] = max(record["oomKill"], sum(counts.values()))
    if infra:
        observed = at if at is not None else int(time.time() * 1000)
        record["oomAt"] = min(record.get("oomAt", observed), observed)
    record["infrastructureOom"] |= infra


def observe(records):
    samples = {}
    for container in managed("container"):
        labels = container.get("Config", {}).get("Labels") or {}
        initial = record_job(labels)
        if not initial:
            continue
        owner = initial["owner"]
        record = records.setdefault(owner, initial)
        memory, oom = cgroup_counts(container)
        samples[owner] = samples.get(owner, 0) + memory
        if oom or container["State"].get("OOMKilled"):
            record_oom(record, container["Id"], max(1, oom), container["HostConfig"]["Memory"] == 0)
    for owner, memory in samples.items():
        record = records[owner]
        record["peakAnonBytes"] = max(memory, record["peakAnonBytes"])
        save(record)


def ancestor_oom(messages, container_id):
    """Distinguish parent and system-wide OOM from a job container's own limit."""
    for line in messages.splitlines():
        if "oom-kill:" not in line:
            continue
        victim = re.search(r"task_memcg=([^,]+)", line)
        if not victim:
            continue
        scope = next(
            (path for path in (Path(victim[1]), *Path(victim[1]).parents)
             if path.name in (container_id, f"docker-{container_id}.scope")),
            None,
        )
        if scope is None:
            continue
        limit = re.search(r"(?:^|,)oom_memcg=([^,]+)", line)
        if limit and Path(limit[1]) in scope.parents:
            return True
        if "constraint=CONSTRAINT_NONE," in line:
            return True
    return False


def kernel_oom(container_id, seconds):
    try:
        messages = subprocess.check_output(
            ["journalctl", "--dmesg", "--quiet", "--output=cat", "--lines=200",
             "--since", f"@{seconds - 5}", "--until", f"@{seconds + 1}"],
            text=True, timeout=5,
        )
        return ancestor_oom(messages, container_id)
    except (OSError, subprocess.SubprocessError):
        return False


def receive_oom_events(events):
    # A Docker OOM event survives even when the cgroup disappears between samples.
    with subprocess.Popen(
        ["/usr/bin/docker", "events", "--filter", "type=container", "--filter", "event=oom",
         "--format", "{{json .}}"],
        stdout=subprocess.PIPE, text=True,
    ) as stream:
        for line in stream.stdout:
            event = json.loads(line)
            labels = event["Actor"]["Attributes"]
            initial = record_job(labels)
            if initial:
                # A vanished container supplies OOM evidence, but no proof of the limit.
                try:
                    containers = list(inspect("container", [event["Actor"]["ID"]]))
                except (KeyError, RuntimeError):
                    containers = []
                container_id, seconds = event["Actor"]["ID"], event["time"]
                infra = (
                    bool(containers) and containers[0]["HostConfig"]["Memory"] == 0
                ) or kernel_oom(container_id, seconds)
                events.put((initial, container_id, infra, seconds * 1000))
        raise RuntimeError("Docker event stream ended")


def export_metrics(records):
    lines = [
        "# TYPE hive_job_peak_anon_memory_bytes gauge",
        "# TYPE hive_job_oom_kill gauge",
    ]
    for record in records.values():
        labels = ",".join(
            f"{key}={json.dumps(record[key])}"
            for key in ("repository", "run", "attempt", "job", "runner", "owner")
        )
        lines.append(f"hive_job_peak_anon_memory_bytes{{{labels}}} {record['peakAnonBytes']}")
        lines.append(f"hive_job_oom_kill{{{labels}}} {record['oomKill']}")
    temporary = METRICS.with_suffix(".tmp")
    temporary.write_text("\n".join(lines) + "\n")
    temporary.replace(METRICS)


def expire_records(records):
    files = sorted(RECORDS.glob("*.json"), key=lambda path: path.stat().st_mtime, reverse=True)
    for index, path in enumerate(files):
        if index >= MAX_RECORDS or time.time() - path.stat().st_mtime > RETENTION_SECONDS:
            records.pop(path.stem, None)
            path.unlink()


def telemetry():
    from queue import Empty, Queue

    METRICS.parent.mkdir(parents=True, mode=0o755, exist_ok=True)
    RECORDS.mkdir(parents=True, mode=0o700, exist_ok=True)
    records = {path.stem: json.loads(path.read_text()) for path in RECORDS.glob("*.json")}
    events = Queue()
    def receive():
        try:
            receive_oom_events(events)
        except Exception as error:
            events.put(error)

    threading.Thread(target=receive, daemon=True).start()
    while True:
        try:
            event = events.get(timeout=2)
            if isinstance(event, Exception):
                raise event
            initial, container_id, infra, at = event
            record = records.setdefault(initial["owner"], initial)
            record_oom(record, container_id, 1, infra, at)
            save(record)
        except Empty:
            pass
        observe(records)
        expire_records(records)
        export_metrics(records)


if __name__ == "__main__":
    mode = sys.argv[1]
    if mode == "telemetry":
        telemetry()
    else:
        cleanup(("container", "network") if mode == "cleanup" else ("volume",))
