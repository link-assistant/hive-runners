/* global Response */
import { strict as assert } from 'node:assert';
import { describe, it } from 'test-anywhere';
import { retryGitlabJobs } from '../src/gitlab-retry.js';
import { gitlabPools, gitlabReleases } from '../src/gitlab.js';
import { validateConfig } from '../src/config.js';
import { runHiveCli } from '../src/cli.js';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const env = { HIVE_GITLAB_TOKEN: 'fixture' };
const job = (id, reason = 'runner_system_failure') => ({
  id,
  name: 'build',
  stage: 'test',
  status: 'failed',
  failure_reason: reason,
});
function fixture(
  jobs,
  { latest = 7, status = 'failed', visibility = 'private' } = {}
) {
  const writes = [];
  const fetcher = async (url, options) => {
    assert.equal(url.origin, 'https://gitlab.example');
    assert.equal(options.headers['private-token'], 'fixture');
    if (options.method === 'POST') {
      writes.push(url.pathname);
      return Response.json({ id: 42 });
    }
    if (url.pathname.endsWith('/jobs')) {
      assert.equal(url.searchParams.get('include_retried'), 'true');
      return Response.json(jobs);
    }
    if (url.pathname.endsWith('/pipelines/7')) {
      return Response.json({ id: 7, ref: 'feature/testing', status });
    }
    if (url.pathname.endsWith('/pipelines')) {
      assert.equal(url.searchParams.get('ref'), 'feature/testing');
      return Response.json([{ id: latest }]);
    }
    return Response.json({ visibility });
  };
  return { writes, fetcher };
}
const options = {
  scope: 'team/project',
  pipeline: 7,
  origin: 'https://gitlab.example',
};
const run = async (jobs, setup) => {
  const f = fixture(jobs, setup);
  return {
    results: await retryGitlabJobs(options, {
      env,
      fetcher: f.fetcher,
      log: () => {},
    }),
    writes: f.writes,
  };
};

describe('GitLab infrastructure retries', () => {
  it('retries infrastructure failures at most twice and never retries a test failure', async () => {
    assert.deepEqual((await run([job(1)])).results, [{ job: 1, retry: 42 }]);
    assert.equal((await run([job(2), job(1)])).writes.length, 1);
    assert.deepEqual((await run([job(3), job(2), job(1)])).writes, []);
    assert.deepEqual((await run([job(1, 'script_failure')])).writes, []);
    assert.deepEqual(
      (await run([job(1, 'stuck_or_timeout_failure')])).writes,
      []
    );
    assert.deepEqual(
      (await run([job(1), { ...job(2, 'script_failure'), name: 'unit-tests' }]))
        .writes,
      []
    );
  });
  it('skips superseded and non-failed pipelines and refuses public projects', async () => {
    assert.deepEqual((await run([job(1)], { latest: 8 })).writes, []);
    assert.deepEqual((await run([job(1)], { status: 'running' })).writes, []);
    await assert.rejects(
      run([job(1)], { visibility: 'public' }),
      /must be private/
    );
  });
  it('does not retry after another actor creates a replacement job', async () => {
    const f = fixture([job(1)]);
    let reads = 0;
    const fetcher = async (url, request) =>
      url.pathname.endsWith('/jobs') && ++reads > 1
        ? Response.json([job(1), job(2)])
        : f.fetcher(url, request);
    assert.deepEqual(
      await retryGitlabJobs(options, { env, fetcher, log: () => {} }),
      []
    );
    assert.equal(f.writes.length, 0);
  });
  it('rechecks failure reason, presence, other failures and the retry cap immediately before a POST', async () => {
    for (const fresh of [
      [],
      [job(3, 'script_failure')],
      [job(3), job(2), job(1)],
      [job(3), { ...job(4, 'script_failure'), name: 'lint' }],
    ]) {
      const f = fixture([job(3)]);
      let reads = 0;
      const fetcher = async (url, request) =>
        url.pathname.endsWith('/jobs') && ++reads > 1
          ? Response.json(fresh)
          : f.fetcher(url, request);
      assert.deepEqual(
        await retryGitlabJobs(options, { env, fetcher, log: () => {} }),
        []
      );
      assert.equal(f.writes.length, 0);
    }
  });
  it('accepts multiple tags through the public CLI', async () => {
    const requests = [];
    await runHiveCli(
      [
        'gitlab-tag',
        '--id',
        '42',
        '--labels',
        'Build,linux',
        '--origin',
        'https://gitlab.example',
        '--json',
      ],
      {
        env,
        fetcher: async (url, request) => {
          requests.push([url.pathname, JSON.parse(request.body)]);
          return Response.json({ id: 42 });
        },
        stdout: () => {},
      }
    );
    assert.deepEqual(requests, [
      [
        '/api/v4/runners/42',
        { tag_list: ['Build', 'linux'], run_untagged: false },
      ],
    ]);
  });
  it('creates a private runner with the complete case-sensitive tag set', async () => {
    const writes = [];
    await runHiveCli(
      [
        'gitlab-create',
        '--scope',
        'team/project',
        '--labels',
        'Build,linux',
        '--json',
      ],
      {
        env,
        stdout: () => {},
        fetcher: async (url, request) => {
          if (request.method === 'POST') {
            writes.push(JSON.parse(request.body));
            return Response.json({ id: 42 });
          }
          return Response.json({ visibility: 'private', id: 7 });
        },
      }
    );
    assert.deepEqual(writes, [
      {
        runner_type: 'project_type',
        project_id: 7,
        description: 'Hive Runners Build',
        locked: true,
        tag_list: ['Build', 'linux'],
        run_untagged: false,
      },
    ]);
  });
});

describe('GitLab placement', () => {
  it('pins host-label identities and workloads to each k3s node', () => {
    const {
      pools: { ci },
    } = validateConfig({
      version: 1,
      cluster: { kind: 'k3s', server: 'one', agents: ['two'] },
      pools: {
        ci: {
          platform: 'gitlab',
          scope: 'team/project',
          hostLabel: true,
          gitlabRunners: {
            two: { gitlabRunnerId: 2, credentialsEnv: 'TWO' },
            one: { gitlabRunnerId: 1, credentialsEnv: 'ONE' },
          },
        },
      },
    });
    assert.deepEqual(
      gitlabPools(ci).map(({ gitlabRunnerId, labels }) => [
        gitlabRunnerId,
        labels,
      ]),
      [
        [1, ['ci', 'one']],
        [2, ['ci', 'two']],
      ]
    );
    assert.deepEqual(
      gitlabPools({ ...ci, capacity: 3 }).map((entry) => entry.capacity),
      [2, 1]
    );
    const releases = gitlabReleases(ci, false, { nodes: ['one', 'two'] });
    assert.deepEqual(
      releases.map(({ name }) => name),
      ['hive-ci-one', 'hive-ci-two']
    );
    assert.match(
      releases[1].values.runners.config,
      /"kubernetes.io\/hostname" = "two"/
    );
    assert.throws(
      () => gitlabReleases(ci, false, { nodes: ['missing'] }),
      /Missing GitLab runner identity/
    );
  });
  it('mounts host Docker only for a trusted private k3s pool', () => {
    const config = {
      version: 1,
      cluster: { kind: 'k3s', server: 'one' },
      pools: {
        ci: {
          platform: 'gitlab',
          scope: 'team/project',
          gitlabRunnerId: 42,
          containerMode: 'hostDocker',
        },
      },
    };
    const {
      pools: { ci },
    } = validateConfig(config);
    const values = gitlabReleases({ ...ci, cgroupParent: 'system-ci.slice' })[0]
      .values;
    assert.match(values.runners.config, /executor = "docker"/);
    assert.match(values.runners.config, /cgroup_parent = "system-ci.slice"/);
    assert.match(
      values.runners.config,
      /service_cgroup_parent = "system-ci.slice"/
    );
    assert.equal(values.volumes[0].hostPath.path, '/var/run/docker.sock');
    assert.throws(
      () =>
        validateConfig({
          ...config,
          accounts: { buyer: { pool: 'ci', keyEnv: 'KEY', rate: 1 } },
        }),
      /cannot use the host Docker daemon/
    );
  });
  it('uses stable unique Helm names for long inventory host names', () => {
    const hosts = [`${'a'.repeat(60)}b`, `${'a'.repeat(60)}c`];
    const {
      pools: { ci },
    } = validateConfig({
      version: 1,
      cluster: { kind: 'k3s', server: hosts[0], agents: [hosts[1]] },
      pools: {
        ci: {
          platform: 'gitlab',
          scope: 'team/project',
          gitlabRunnerId: 42,
          containerMode: 'hostDocker',
        },
      },
    });
    const releases = gitlabReleases(ci);
    assert.equal(new Set(releases.map(({ name }) => name)).size, 2);
    assert.ok(releases.every(({ name }) => name.length <= 53));
    assert.deepEqual(releases, gitlabReleases(ci));
  });
});

describe('GitLab OOM evidence', () => {
  it('requires exact job, runner, origin and time and keeps the ordinary failure guard', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gitlab-evidence-'));
    try {
      const failed = {
        ...job(99, 'script_failure'),
        runner: { id: 42 },
        started_at: '2026-01-01T00:00:00Z',
        finished_at: '2026-01-01T00:01:00Z',
      };
      const record = {
        platform: 'gitlab',
        origin: options.origin,
        repository: options.scope,
        run: '7',
        job: '99',
        runner: '42',
        infrastructureOom: true,
        oomKill: 1,
        oomAt: Date.parse('2026-01-01T00:00:30Z'),
      };
      for (const change of [
        { job: '98' },
        { runner: '43' },
        { origin: 'https://other.example' },
        { oomAt: 0 },
        { infrastructureOom: false },
        {},
      ]) {
        await writeFile(
          join(directory, '2487d8ae-0143-4f4b-ba1d-de5972aab152.json'),
          JSON.stringify({ ...record, ...change })
        );
        const f = fixture([failed]);
        await retryGitlabJobs(
          { ...options, directory },
          { env, fetcher: f.fetcher, log: () => {} }
        );
        assert.equal(f.writes.length, Object.keys(change).length ? 0 : 1);
      }
      const f = fixture([
        failed,
        { ...job(100, 'script_failure'), name: 'tests' },
      ]);
      await retryGitlabJobs(
        { ...options, directory },
        { env, fetcher: f.fetcher, log: () => {} }
      );
      assert.deepEqual(f.writes, []);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
