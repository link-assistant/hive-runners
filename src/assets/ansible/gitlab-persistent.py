"""Converge one GitLab manager with bounded concurrency, draining before edits.

The runner identity is supplied by the operator and remains registered on count=0.
SIGQUIT stops polling and waits for active jobs. Never force-kill active jobs.
"""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import time

BASE = Path('/var/lib/hive-runners/gitlab-static')
UNITS = Path('/etc/systemd/system')


def systemctl(*args):
    return subprocess.check_output(['systemctl', *args], text=True).strip()


def config_text(spec, token):
    quote = json.dumps
    lines = [f'concurrent = {max(1, spec["count"])}', 'shutdown_timeout = 86400',
             '[[runners]]', f'  name = {quote(spec["instancePrefix"])}',
             f'  url = {quote(spec["gitlabUrl"])}', f'  token = {quote(token)}',
             f'  limit = {spec["count"]}',
             f'  executor = {quote("docker" if spec["containerMode"] == "hostDocker" else "shell")}']
    if spec.get('certificates'):
        lines.append(f'  tls-ca-file = {quote(str(BASE / spec["instancePrefix"] / "ca.crt"))}')
    if spec['containerMode'] == 'hostDocker':
        lines += ['  [runners.docker]', f'    image = {quote(spec["runnerImage"])}',
                  '    privileged = false', '    disable_cache = true', '    volumes = []',
                  '    [runners.docker.container_labels]',
                  f'      "hive-runners.net/gitlab-origin" = {quote(spec["gitlabUrl"])}',
                  f'      "hive-runners.net/gitlab-runner" = {quote(str(spec["gitlabRunnerId"]))}']
        if spec.get('cgroupParent'):
            lines.insert(lines.index('    [runners.docker.container_labels]'),
                         f'    cgroup_parent = {quote(spec["cgroupParent"])}')
            lines.insert(lines.index('    [runners.docker.container_labels]'),
                         f'    service_cgroup_parent = {quote(spec["cgroupParent"])}')
        lines += ['  [runners.feature_flags]', '    FF_NETWORK_PER_BUILD = true']
    return '\n'.join(lines) + '\n'


def service_text(spec, directory):
    return ('# Managed by hive-runners\n[Unit]\nWants=network-online.target\n'
            'After=network-online.target\n[Service]\n'
            f'Slice={spec["slice"]}\n'
            f'ExecStart={spec["binary"]} run --config {directory}/config.toml '
            '--working-directory /var/lib/hive-runners/home --user hive-static\n'
            'KillSignal=SIGQUIT\nKillMode=process\nTimeoutStopSec=infinity\n'
            'SendSIGKILL=no\nRestart=always\nRestartSec=5\n'
            '[Install]\nWantedBy=multi-user.target\n')


def drain(unit, spec):
    systemctl('stop', '--no-block', unit)
    deadline = time.monotonic() + spec['waitSeconds']
    while True:
        state = systemctl('show', '--property=ActiveState', '--value', unit)
        if state in ('inactive', 'failed', ''):
            return
        if time.monotonic() >= deadline:
            raise RuntimeError(f'{unit} is still draining; configuration was preserved')
        time.sleep(min(spec['pollSeconds'], max(0, deadline - time.monotonic())))


def converge(spec, token):
    name = spec['instancePrefix']
    directory = BASE / name
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(directory, 0o700)
    unit = f'hive-gitlab-{name}.service'
    service = UNITS / unit
    config = directory / 'config.toml'
    desired = config_text(spec, token)
    text = service_text(spec, directory)
    cert = '\n'.join(spec.get('certificates', {}).values())
    ca = directory / 'ca.crt'
    changed = (not config.exists() or config.read_text() != desired or
               not service.exists() or service.read_text() != text or
               (ca.read_text() if ca.exists() else '') != cert)
    if service.exists() and (changed or spec['count'] == 0):
        drain(unit, spec)
    if spec['count'] == 0:
        removed = service.exists() or config.exists() or ca.exists()
        if service.exists():
            systemctl('disable', unit)
            service.unlink()
            systemctl('daemon-reload')
        config.unlink(missing_ok=True)
        ca.unlink(missing_ok=True)
        return removed
    if changed:
        config.write_text(desired)
        os.chmod(config, 0o600)
        ca.write_text(cert)
        service.write_text(text)
        systemctl('daemon-reload')
    systemctl('enable', '--now', unit)
    return changed


if __name__ == '__main__':
    BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (BASE / '.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if converge(json.loads(os.environ['HIVE_PERSISTENT']), os.environ['HIVE_PERSISTENT_TOKEN']):
            print('changed')
