"""Converge persistent runner slots on one trusted Linux host."""
import fcntl
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import tarfile
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

BASE = Path("/var/lib/hive-runners/static")
UNITS = Path("/etc/systemd/system")
CGROUP = Path("/sys/fs/cgroup")
USER = "hive-static"
STATE_FILES = (".runner", ".credentials", ".credentials_rsaparams", ".env", ".path")


def systemctl(*args, check=True):
    return subprocess.run(["systemctl", *args], check=check, text=True, stdout=subprocess.PIPE).stdout.strip()


def write(path, content):
    temporary = path.with_suffix(".new")
    temporary.write_text(content)
    temporary.replace(path)


def run_user(directory, *args, token=None):
    account = pwd.getpwnam(USER)
    env = {"HOME": account.pw_dir, "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
    if token:
        env["ACTIONS_RUNNER_INPUT_TOKEN"] = token
    return subprocess.check_output(
        args, cwd=directory, env=env, user=account.pw_uid, group=account.pw_gid,
        extra_groups=os.getgrouplist(USER, account.pw_gid), text=True,
    )


class GitHub:
    def __init__(self, scope, token):
        self.base = f"https://api.github.com/repos/{scope}/actions/runners"
        self.headers = {
            "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        }

    def request(self, suffix, method="GET", allow_missing=False):
        request = Request(self.base + suffix, headers=self.headers, method=method)
        try:
            with urlopen(request, timeout=15) as result:
                return json.load(result) if result.status != 204 else None
        except HTTPError as error:
            if allow_missing and error.code == 404:
                return None
            raise

    def registered(self, name):
        for page in range(1, 101):
            runners = self.request(f"?name={name}&per_page=100&page={page}")["runners"]
            for runner in runners:
                if runner["name"].lower() == name.lower():
                    return runner
            if len(runners) < 100:
                return None
        raise RuntimeError("Too many runner registrations")


def worker_present(cgroup):
    for members in cgroup.rglob("cgroup.procs"):
        for member in members.read_text().split():
            try:
                executable = os.readlink(f"/proc/{member}/exe")
                if Path(executable.removesuffix(" (deleted)")).name == "Runner.Worker":
                    return True
            except FileNotFoundError:
                continue
    return False


def stop_idle(unit, slot, spec, github, runner_id):
    """Freeze launch briefly while checking for workers, then stop only an empty listener."""
    (slot / "maintenance").touch()
    deadline = time.monotonic() + spec["waitSeconds"]
    while True:
        remote = github.request(f"/{runner_id}", allow_missing=True) if runner_id else None
        control_group = systemctl("show", "-p", "ControlGroup", "--value", unit)
        if not control_group:
            systemctl("stop", unit)
            return
        cgroup = CGROUP / control_group.lstrip("/")
        if not cgroup.exists():
            systemctl("stop", unit)
            return
        if not (cgroup / "cgroup.kill").is_file():
            raise RuntimeError("Idle-only updates require a cgroup v2 kernel with cgroup.kill")
        if not remote or remote.get("busy") is False:
            freezer = cgroup / "cgroup.freeze"
            try:
                freezer.write_text("1")
                freeze_deadline = time.monotonic() + 2
                while "frozen 1" not in (cgroup / "cgroup.events").read_text().splitlines():
                    if time.monotonic() >= freeze_deadline:
                        raise RuntimeError(f"Could not freeze an idle {unit} for verification")
                    time.sleep(0.02)
                if not worker_present(cgroup):
                    (cgroup / "cgroup.kill").write_text("1")
                    systemctl("stop", unit)
                    return
            except FileNotFoundError:
                # The service exited independently before the freeze.
                if (cgroup / "cgroup.procs").exists():
                    raise
            finally:
                if freezer.exists():
                    freezer.write_text("0")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RuntimeError(f"{unit} is still busy after {spec['waitSeconds']} seconds")
        time.sleep(min(spec["pollSeconds"], remaining))


def service_text(slot, directory, spec):
    user_env = ""
    if spec["containerMode"] == "hostDocker":
        user_env = (
            "Environment=PATH=/usr/local/lib/hive-runners/bin:/usr/bin:/bin\n"
            f"Environment=HIVE_CGROUP_PARENT={spec['cgroupParent']}\n"
            f"Environment=HIVE_JOB_STATE={slot}/work/.hive-job\n"
            "Environment=ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/lib/hive-runners/bin/job-start\n"
        )
    launch = f"{directory}/run.sh"
    if user_env:
        launch = f"/usr/bin/flock --shared {slot}/work/.hive-live {launch}"
    return (
        "# Managed by hive-runners\n[Unit]\n"
        "Wants=network-online.target\nAfter=network-online.target\n"
        f"ConditionPathExists=!{slot}/maintenance\n[Service]\n"
        f"User={USER}\nSlice={spec['slice']}\nWorkingDirectory={directory}\n"
        f"{user_env}ExecStart={launch}\nRestart=always\nRestartSec=5s\n"
        "[Install]\nWantedBy=multi-user.target\n"
    )


def stage(slot, directory, spec):
    marker = slot / f"archive-{directory.name}"
    if directory.exists() and marker.is_file():
        return
    if directory.exists():
        shutil.rmtree(directory)
    directory.mkdir()
    with tarfile.open(spec["archive"], "r:gz") as archive:
        archive.extractall(directory, filter="data")
    account = pwd.getpwnam(USER)
    os.chown(directory, account.pw_uid, account.pw_gid)
    work = slot / "work"
    work.mkdir(exist_ok=True)
    os.chown(work, account.pw_uid, account.pw_gid)
    (directory / "_work").symlink_to(work, target_is_directory=True)
    marker.touch()


def configured_id(directory):
    try:
        record = json.loads(run_user(directory, "/usr/bin/cat", ".runner"))
        return {key.lower(): value for key, value in record.items()}["agentid"]
    except subprocess.CalledProcessError:
        return None


def converge(slot, spec, github, absent):
    name = slot.name
    unit = f"hive-static-{name}.service"
    unit_path = UNITS / unit
    saved = slot / "settings.json"
    old = json.loads(saved.read_text()) if saved.is_file() else {}
    if old and old["scope"] != spec["scope"]:
        raise RuntimeError(f"Remove {name} from {old['scope']} before changing repositories")
    if unit_path.exists() and not unit_path.read_text().startswith("# Managed by hive-runners\n"):
        raise RuntimeError(f"Refusing to overwrite an unmanaged unit {unit}")
    directory = slot / spec["version"]
    remote = github.registered(name)
    runner_id = old.get("runnerId")
    recovered_registration = False
    if old and remote and remote["id"] != runner_id:
        # A previous pass can register successfully and fail before writing settings.
        if absent or not directory.is_dir() or configured_id(directory) != remote["id"]:
            raise RuntimeError(f"Runner registration for {name} changed outside hive-runners")
        runner_id = remote["id"]
        recovered_registration = True
    if absent and not old and not unit_path.exists() and not remote:
        return False

    current = slot / old["version"] if old else None
    content = service_text(slot, directory, spec)
    settings = {key: spec[key] for key in ("scope", "version", "labels", "containerMode")}
    settings["sha256"] = spec.get("sha256")
    if old and old["version"] == spec["version"] and old.get("sha256") != spec["sha256"]:
        raise RuntimeError(f"The pinned digest changed for runner {spec['version']}; use a new version")
    if (
        not absent and remote and runner_id and unit_path.exists() and
        unit_path.read_text() == content and (directory / ".runner").is_file() and
        old == {**settings, "runnerId": runner_id} and not (slot / "maintenance").exists()
    ):
        before = systemctl("is-active", unit, check=False)
        systemctl("enable", "--now", unit)
        return before != "active"

    slot.mkdir(exist_ok=True)
    if not absent:
        stage(slot, directory, spec)
        if remote and not runner_id:
            if configured_id(directory) != remote["id"]:
                raise RuntimeError(f"Refusing to replace an unmanaged GitHub runner called {name}")
            runner_id = remote["id"]
    elif remote and not old:
        raise RuntimeError(f"Refusing to remove an unmanaged GitHub runner called {name}")

    try:
        if unit_path.exists():
            stop_idle(unit, slot, spec, github, runner_id)
        if absent:
            if remote:
                github.request(f"/{runner_id}", "DELETE", allow_missing=True)
            if unit_path.exists():
                systemctl("disable", unit)
                unit_path.unlink()
                systemctl("daemon-reload")
            shutil.rmtree(slot)
            return True

        if remote and current and current != directory and not recovered_registration:
            for file in STATE_FILES:
                if (current / file).is_file():
                    run_user(directory, "/usr/bin/cp", "--remove-destination", str(current / file), file)
        if not remote:
            for file in STATE_FILES:
                run_user(directory, "/usr/bin/rm", "-f", file)
            token = github.request("/registration-token", "POST")["token"]
            run_user(directory, "./config.sh", "--unattended", "--disableupdate", "--url",
                     f"https://github.com/{spec['scope']}", "--name", name,
                     "--labels", ",".join(spec["labels"]), "--work", "_work", token=token)
            runner_id = configured_id(directory)
            if not isinstance(runner_id, int):
                raise RuntimeError(f"Could not read the new registration for {name}")
        desired_labels = {label.lower() for label in spec["labels"]}
        if remote and set(label["name"].lower() for label in remote["labels"] if label["type"] == "custom") != desired_labels:
            # Label changes are applied in place, preserving the registration identity.
            github_labels = Request(
                f"{github.base}/{runner_id}/labels",
                headers={**github.headers, "Content-Type": "application/json"},
                data=json.dumps({"labels": spec["labels"]}).encode(), method="PUT",
            )
            with urlopen(github_labels, timeout=15):
                pass
        write(unit_path, content)
        write(saved, json.dumps({**settings, "runnerId": runner_id}))
        systemctl("daemon-reload")
    except Exception:
        if unit_path.exists():
            (slot / "maintenance").unlink(missing_ok=True)
            systemctl("start", unit, check=False)
        raise
    (slot / "maintenance").unlink(missing_ok=True)
    systemctl("enable", "--now", unit)
    return True


def main(spec, github):
    BASE.mkdir(parents=True, mode=0o755, exist_ok=True)
    with (BASE / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        prefix = spec["instancePrefix"]
        desired = {f"{prefix}-{index}" for index in range(1, spec["count"] + 1)}
        prefix_with_dash = f"{prefix}-"
        existing = {
            slot.name for slot in BASE.glob(f"{prefix_with_dash}*")
            if slot.name.removeprefix(prefix_with_dash).isdigit()
        }
        changed = False
        for name in sorted(existing | desired):
            changed |= converge(BASE / name, spec, github, name not in desired)
        if changed:
            print("changed")


if __name__ == "__main__":
    config = json.loads(os.environ["HIVE_PERSISTENT"])
    main(config, GitHub(config["scope"], os.environ.pop("HIVE_PERSISTENT_TOKEN")))
