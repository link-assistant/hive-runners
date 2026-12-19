"""Exercise native GitLab lifecycle and label adapters without Docker or systemd."""
import importlib.util
import json
import re
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True


def load(name):
    source = Path(__file__).parents[2] / 'src/assets/ansible' / (name + '.py')
    spec = importlib.util.spec_from_file_location(name, source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


runner = load('gitlab-persistent')
ops = load('host-operations')
native = ops.gitlab_operations


class GitLabOperationsTest(unittest.TestCase):
    def test_native_labels_and_conservative_cleanup(self):
        labels = {
            native.HIVE + 'gitlab-origin': 'https://gitlab.example',
            native.HIVE + 'gitlab-runner': '42',
            native.PREFIX + 'job.url': 'https://gitlab.example/team/sub/project/-/jobs/99',
            native.PREFIX + 'job.id': '99',
            native.PREFIX + 'pipeline.id': '7',
        }
        record = ops.record_job(labels)
        self.assertEqual(record['repository'], 'team/sub/project')
        self.assertEqual(record['job'], '99')
        self.assertEqual(record['runner'], '42')
        self.assertEqual(record['platform'], 'gitlab')
        self.assertIsNone(ops.record_job({**labels, native.HIVE + 'gitlab-origin': 'https://other.example'}))
        self.assertIsNone(ops.record_job({**labels, native.PREFIX + 'job.id': '100'}))
        network = {k: v for k, v in labels.items() if not k.startswith(native.HIVE)}
        with tempfile.TemporaryDirectory() as root:
            with patch.object(native.subprocess, 'run') as command:
                command.return_value.returncode = 0
                self.assertTrue(native.binding_active(labels, root))
                pattern = command.call_args.args[0][-1]
                for process in ['gitlab-runner', 'gitlab-runner-18.6.1-amd64'[:15]]:
                    self.assertTrue(re.fullmatch(pattern, process))
                command.return_value.returncode = 1
                self.assertFalse(native.binding_active(labels, root))
                self.assertTrue(native.binding_active(network, root))
                (Path(root) / (record['owner'] + '.json')).write_text(json.dumps(record))
                self.assertFalse(native.binding_active(network, root))
                command.return_value.returncode = 2
                self.assertTrue(native.binding_active(network, root))
        with patch.object(ops, 'managed', return_value=[{
                'Config': {'Labels': labels}, 'Id': 'container', 'State': {'Pid': 1},
                'HostConfig': {'Memory': 512}}]), \
                patch.object(ops, 'cgroup_counts', return_value=(1024, 1)), patch.object(ops, 'save'):
            records = {}
            ops.observe(records)
            observed = records[record['owner']]
            self.assertEqual(observed['peakAnonBytes'], 1024)
            self.assertEqual(observed['oomKill'], 1)
            self.assertFalse(observed['infrastructureOom'])

    def test_persistent_idempotence_upgrade_and_zero(self):
        spec = dict(count=2, instancePrefix='ci-one', gitlabUrl='https://gitlab.example',
                    containerMode='process', slice='system-ci.slice', binary='/cache/runner',
                    waitSeconds=0, pollSeconds=1)
        with tempfile.TemporaryDirectory() as root:
            units, data = Path(root) / 'units', Path(root) / 'data'
            units.mkdir()
            with patch.object(runner, 'BASE', data), patch.object(runner, 'UNITS', units), \
                    patch.object(runner, 'systemctl', return_value='inactive') as command:
                self.assertTrue(runner.converge(spec, 'fixture'))
                self.assertFalse(runner.converge(spec, 'fixture'))
                self.assertFalse(any(call.args[0] == 'stop' for call in command.call_args_list))
                config = data / 'ci-one/config.toml'
                command.return_value = 'deactivating'
                with self.assertRaisesRegex(RuntimeError, 'still draining'):
                    runner.converge({**spec, 'count': 0}, 'replacement')
                self.assertIn('fixture', config.read_text())
                self.assertTrue(list(units.iterdir()))
                command.return_value = 'inactive'
                self.assertEqual(config.stat().st_mode & 0o777, 0o600)
                self.assertTrue(runner.converge({**spec, 'count': 1}, 'fixture'))
                self.assertIn('concurrent = 1', config.read_text())
                self.assertTrue(any(call.args[0] == 'stop' for call in command.call_args_list))
                self.assertTrue(runner.converge({**spec, 'count': 0}, 'fixture'))
                self.assertFalse(config.exists())
                self.assertFalse(list(units.iterdir()))
                self.assertFalse(runner.converge({**spec, 'count': 0}, 'fixture'))
                config.write_text('stale credentials')
                self.assertTrue(runner.converge({**spec, 'count': 0}, 'fixture'))
                self.assertFalse(config.exists())


if __name__ == '__main__':
    unittest.main()
