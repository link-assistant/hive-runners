"""Translate official GitLab Docker labels without wrapping its Docker API.

Only configured Hive containers opt in. Networks require prior root-owned job
evidence. Never collect resources while any native manager could still use them.
GitLab owns anonymous volumes; persistent runner caching is disabled by Hive.
"""
import json
from pathlib import Path
import re
import subprocess
from urllib.parse import urlsplit, unquote
from uuid import uuid5, NAMESPACE_URL

PREFIX = 'com.gitlab.gitlab-runner.'
HIVE = 'hive-runners.net/'


def native_job(labels):
    raw = labels.get(PREFIX + 'job.url', '')
    url = urlsplit(raw)
    match = re.fullmatch(r'/(.+)/-/jobs/([0-9]+)', unquote(url.path))
    if url.scheme != 'https' or not url.netloc or not match or url.query or url.fragment:
        return None
    repository, job = match.groups()
    if not re.fullmatch(r'[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+', repository):
        return None
    if job != labels.get(PREFIX + 'job.id'):
        return None
    origin = f'{url.scheme}://{url.netloc}'
    return dict(owner=str(uuid5(NAMESPACE_URL, f'{origin}/jobs/{job}')),
                origin=origin, repository=repository, job=job)


def record_job(labels):
    job = native_job(labels)
    if not job or labels.get(HIVE + 'gitlab-origin') != job['origin']:
        return None
    runner = labels.get(HIVE + 'gitlab-runner', '')
    pipeline = labels.get(PREFIX + 'pipeline.id', '')
    if not runner.isdigit() or not pipeline.isdigit():
        return None
    return dict(**job, platform='gitlab', run=pipeline, attempt=job['job'],
                runner=runner, peakAnonBytes=0, oomKill=0, infrastructureOom=False)


def binding_active(labels, records):
    job = native_job(labels)
    if not job:
        return True
    # A network has native labels only. Require evidence created from an opted-in
    # job container before considering it owned by Hive.
    if not record_job(labels):
        path = Path(records) / (job['owner'] + '.json')
        try:
            record = json.loads(path.read_text())
            if record.get('platform') != 'gitlab' or any(record.get(k) != v for k, v in job.items()):
                return True
        except (OSError, ValueError):
            return True
    try:
        # Linux truncates versioned manager binary names to 15 characters.
        result = subprocess.run(['pgrep', '-x', 'gitlab-runner.*'], capture_output=True, timeout=5)
        # A stopped manager cannot start helpers, uploads or services later.
        # Unknown process state is deliberately treated as active ownership.
        return result.returncode != 1
    except (OSError, subprocess.SubprocessError):
        return True
