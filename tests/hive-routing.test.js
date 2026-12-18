import { strict as assert } from 'node:assert';
import { describe, it } from 'test-anywhere';
import { validateConfig } from '../src/config.js';
import { ledger } from '../src/control/usage.js';
import { openStore } from '../src/control/store.js';

const now = Date.parse('2026-01-01T10:00:00Z');
const started = new Date(now - 30000).toISOString();
const completed = new Date(now).toISOString();
const repo = 'org/repo';
const allowed = new Set(['ci']);
function github(labels, action = 'queued') {
  return {
    action,
    repository: { full_name: repo, private: true },
    workflow_job: {
      id: 1,
      labels,
      runner_name: 'ci-light-abc-runner-123',
      created_at: new Date(now - 34000).toISOString(),
      started_at: started,
      completed_at: completed,
      conclusion: 'failure',
    },
  };
}

describe('fleet webhook parity', () => {
  it('routes GitHub class aliases without accepting wrong hosts, platforms or secrets', () => {
    const config = validateConfig({
      version: 1,
      cluster: { kind: 'k3s', server: 'one', agents: ['two'] },
      pools: {
        ci: {
          scope: repo,
          classes: {
            light: {
              cpuMillis: 500,
              memoryMiB: 1024,
              labels: ['build'],
              hostLabel: true,
            },
          },
        },
      },
    });
    const usage = ledger(openStore(), config, () => now);
    const queued = github(['self-hosted', 'BUILD', 'one']);
    assert.equal(usage.ingest(queued, new Set()), false);
    assert.equal(
      usage.ingest(github(['ci-light', 'one', 'two']), allowed),
      false
    );
    assert.equal(usage.ingest(github(['ci-light', 'windows']), allowed), false);
    assert.equal(usage.ingest(github(['ci']), allowed), false);
    assert.equal(usage.ingest(queued, allowed), true);
    assert.equal(usage.workloads().ci.queued, 1);
    assert.equal(
      usage.ingest(github(['CI-light'], 'completed'), allowed),
      true
    );
    assert.equal(usage.workloads().ci.queued, 0);
  });

  it('rejects unsupported extra labels even on a primary label match', () => {
    const usage = ledger(
      openStore(),
      validateConfig({ version: 1, pools: { ci: { scope: repo } } })
    );
    assert.equal(usage.ingest(github(['ci', 'unrelated']), allowed), false);
  });

  it('keeps bounded, replay-safe queue, cost, failure and execution counters for both platforms', () => {
    const config = validateConfig({
      version: 1,
      pools: {
        ci: { scope: repo, labels: ['build'] },
        lab: { scope: repo, platform: 'gitlab', gitlabRunnerId: 2 },
      },
    });
    const store = openStore();
    const usage = ledger(store, config, () => now);
    const event = github(['BUILD'], 'completed');
    event.workflow_job.runner_name = 'ci-abc-runner-123';
    const job = {
      id: 2,
      runner: { id: 2 },
      status: 'success',
      tag_list: ['lab'],
      queued_duration: 0.25,
      started_at: started,
      finished_at: completed,
    };
    for (let i = 0; i < 2; i++) {
      usage.ingest(event, allowed);
      usage.ingestGitlab(repo, job, new Set(['lab']));
    }
    const metrics = ledger(store, config, () => now).metrics();
    assert.deepEqual(metrics.ci, {
      finished_jobs_total: 1,
      failed_jobs_total: 1,
      execution_seconds_total: 30,
      queue_seconds_total: 4,
      queue_samples_total: 1,
      charged_cents_total: 0,
    });
    assert.deepEqual(metrics.lab, {
      ...metrics.ci,
      failed_jobs_total: 0,
      queue_seconds_total: 0.25,
    });
  });
});

it('routes overlapping tags by priority until GitLab confirms a different authorized runner', () => {
  const pool = { scope: repo, platform: 'gitlab', labels: ['shared'] };
  const config = validateConfig({
    version: 1,
    pools: {
      first: { ...pool, priority: 1, gitlabRunnerId: 1 },
      second: { ...pool, priority: 2, gitlabRunnerId: 2 },
    },
  });
  const usage = ledger(openStore(), config, () => now);
  const names = ['first', 'second'];
  const job = { id: 9, status: 'pending', tag_list: ['shared'] };
  assert.equal(usage.ingestGitlab(repo, job, names), true);
  assert.equal(usage.workloads().second.queued, 1);
  assert.equal(
    usage.ingestGitlab(
      repo,
      { ...job, status: 'running', runner: { id: 1 } },
      names
    ),
    true
  );
  assert.equal(usage.workloads().first.running, 1);
  assert.equal(usage.workloads().second.queued, 0);
});

it('settles an overlapping GitHub label only for the matching ARC scale set', () => {
  const pool = { scope: repo, labels: ['shared'] };
  const usage = ledger(
    openStore(),
    validateConfig({
      version: 1,
      pools: {
        ci: { ...pool, priority: 2 },
        'ci-light': { ...pool, priority: 1 },
      },
    }),
    () => now
  );
  const event = github(['shared'], 'completed');
  usage.ingest(event, new Set(['ci', 'ci-light']));
  assert.equal(usage.metrics()['ci-light'].finished_jobs_total, 1);
  event.workflow_job.id = 2;
  usage.ingest(event, allowed);
  assert.equal(usage.metrics().ci.finished_jobs_total, 0);
});
