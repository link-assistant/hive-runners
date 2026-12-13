"""Exercise the host programs with disposable files and a simulated GitHub API."""
import fcntl
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


def load(name):
    source = Path(__file__).parents[2] / "src" / "assets" / "ansible" / (name + ".py")
    spec = importlib.util.spec_from_file_location(name, source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


persistent = load("persistent")
operations = load("host-operations")


class GitHub:
    runner = None

    def registered(self, name):
        return self.runner

    def request(self, suffix, method="GET", allow_missing=False):
        if suffix == "/registration-token":
            return {"token": "fixture-registration"}
        assert suffix == "/42"
        if method == "DELETE":
            self.runner = None
        return self.runner


class HostOperationsTest(unittest.TestCase):
    def test_persistent_slot_idempotence_busy_upgrade_and_scale_down(self):
        with tempfile.TemporaryDirectory() as root:
            home = Path(root)
            slot = home / "fixture-1"
            github = GitHub()
            systemctl = []
            spec = dict(scope="org/repo", version="2.339.0", sha256="fixture", labels=["deploy"],
                        containerMode="process", slice="system-ci.slice", waitSeconds=1, pollSeconds=1)

            def command(*args, **kwargs):
                systemctl.append(args)
                if args[0] == "is-active":
                    return "active"
                if args[0] == "show":
                    return "/test"
                return ""

            def stage(slot, directory, spec):
                directory.mkdir(exist_ok=True)

            def user(directory, tool, *args, token=None):
                if tool == "./config.sh":
                    self.assertEqual(token, "fixture-registration")
                    github.runner = {"id": 42, "busy": False, "labels": [{"type": "custom", "name": "deploy"}]}
                    (directory / ".runner").write_text(json.dumps({"agentId": 42}))
                if tool == "/usr/bin/cat":
                    return (directory / args[0]).read_text()

            cgroup = home / "test"
            cgroup.mkdir()
            for filename in ("cgroup.kill", "cgroup.freeze"):
                (cgroup / filename).touch()
            (cgroup / "cgroup.events").write_text("frozen 1\n")

            with (patch.object(persistent, "UNITS", home),
                  patch.object(persistent, "CGROUP", home),
                  patch.object(persistent, "systemctl", command),
                  patch.object(persistent, "run_user", user),
                  patch.object(persistent, "stage", stage),
                  patch.object(persistent, "worker_present", return_value=True),
                  patch.object(persistent.time, "sleep"),
                  patch.object(persistent.time, "monotonic", side_effect=[0, 2, 4])):
                self.assertTrue(persistent.converge(slot, spec, github, False))
                unit = home / "hive-static-fixture-1.service"
                self.assertIn("Restart=always", unit.read_text())
                self.assertFalse(persistent.converge(slot, spec, github, False))
                # GitHub can report idle just as a local worker starts.
                with self.assertRaisesRegex(RuntimeError, "still busy"):
                    persistent.converge(slot, {**spec, "version": "2.340.0"}, github, False)
                self.assertEqual((cgroup / "cgroup.kill").read_text(), "")
                self.assertIn("2.339.0/run.sh", unit.read_text())

            with (patch.object(persistent, "UNITS", home),
                  patch.object(persistent, "CGROUP", home),
                  patch.object(persistent, "systemctl", command),
                  patch.object(persistent, "worker_present", return_value=False)):
                self.assertTrue(persistent.converge(slot, spec, github, True))
                self.assertIsNone(github.runner)
                self.assertFalse(unit.exists())
                self.assertFalse(persistent.converge(slot, spec, github, True))

    def test_cleanup_refuses_live_and_ambiguous_owners(self):
        with tempfile.TemporaryDirectory() as root:
            workspace = Path(root)
            state = workspace / ".hive-job"
            owner = "abcd1234-1234-1234-1234-123456789abc"
            state.write_text(owner + " org/repo 1 1 build runner\n")
            lock = workspace / ".hive-live"
            lock.touch()
            resource = {"Id": "fixture-container", "Created": "2020-01-01T00:00:00Z",
                        "Config": {"Labels": {"hive-runners.net/owner": owner}}}
            with (patch.object(operations, "owner_state", return_value=(owner, state)),
                  patch.object(operations, "managed", return_value=[resource]),
                  patch.object(operations, "docker") as docker):
                with lock.open() as held:
                    fcntl.flock(held, fcntl.LOCK_SH)
                    operations.cleanup(("container",))
                    docker.assert_not_called()
                operations.cleanup(("container",))
                docker.assert_called_once_with("container", "rm", "--force", "fixture-container")
            self.assertTrue(operations.docker_binding_active({}))

    def test_oom_count_preserves_max_and_deduplicates_event_and_poll(self):
        record = {"oomKill": 0, "infrastructureOom": False}
        operations.record_oom(record, "service", 2, False)
        operations.record_oom(record, "service", 1, False)
        operations.record_oom(record, "job", 1, True)
        self.assertEqual(record["oomKill"], 3)
        self.assertTrue(record["infrastructureOom"])

    def test_kernel_oom_uses_the_container_and_limit_cgroup(self):
        container = "a" * 64
        parent = "/system.slice/system-ci.slice"
        scope = f"{parent}/docker-{container}.scope"
        for limiting_group, infrastructure in ((parent, True), (scope, False)):
            message = (
                f"oom-kill:constraint=CONSTRAINT_MEMCG,oom_memcg={limiting_group},"
                f"task_memcg={scope}/worker,task=postgres"
            )
            self.assertEqual(operations.ancestor_oom(message, container), infrastructure)
            self.assertFalse(operations.ancestor_oom(message, "b" * 64))
        global_oom = f"oom-kill:constraint=CONSTRAINT_NONE,task_memcg={scope},task=postgres"
        self.assertTrue(operations.ancestor_oom(global_oom, container))

    def test_grafana_metric_names_match_the_export(self):
        with tempfile.TemporaryDirectory() as root:
            metrics = Path(root) / "jobs.prom"
            record = {"repository": "org/repo", "run": "12", "attempt": "1", "job": "build",
                      "runner": "node-1", "owner": "example", "peakAnonBytes": 2048, "oomKill": 2}
            with patch.object(operations, "METRICS", metrics):
                operations.export_metrics({"example": record})
            relative = Path(__file__).parents[2] / "charts" / "hive-runners" / "dashboards" / "fleet.json"
            dashboard = json.loads(relative.read_text())
            for name, value in (("hive_job_peak_anon_memory_bytes", 2048), ("hive_job_oom_kill", 2)):
                self.assertIn(name, [target["expr"] for panel in dashboard["panels"] for target in panel.get("targets", [])])
                self.assertRegex(metrics.read_text(), rf'{name}\{{.*job="build".*\}} {value}\n')


if __name__ == "__main__":
    unittest.main()
