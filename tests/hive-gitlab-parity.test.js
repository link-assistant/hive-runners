/* global Response */
import { strict as assert } from 'node:assert';
import { describe, it } from 'test-anywhere';
import { execFileSync } from 'node:child_process';
import { validateConfig } from '../src/config.js';
import {
  gitlabClient,
  gitlabPools,
  gitlabReleases,
  gitlabRunnerAuth,
  gitlabValues,
} from '../src/gitlab.js';
import { matchesLabels, sameLabels } from '../src/labels.js';
import { persistentHost } from '../src/persistent.js';
import { allocation } from '../src/resources.js';
import { deploy, renderInfrastructure } from '../src/infrastructure.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const input = (pool = {}) => ({
  version: 1,
  pools: {
    ci: {
      platform: 'gitlab',
      scope: 'team/project',
      gitlabRunnerId: 42,
      ...pool,
    },
  },
});
const fetcher = async (url, options) => {
  if (url.pathname.endsWith('/verify')) {
    return Response.json({ id: 42 });
  }
  if (options.method === 'DELETE') {
    return new Response(null, { status: 204 });
  }
  if (url.pathname.endsWith('/runners/42')) {
    return Response.json({
      runner_type: 'project_type',
      locked: true,
      projects: [{ id: 7 }],
      paused: false,
      run_untagged: false,
      tag_list: ['ci'],
    });
  }
  return Response.json({ id: 7, visibility: 'private' });
};

it('reads authenticated GitLab quota without interpreting missing headers as zero usage', async () => {
  const usage = (headers) =>
    gitlabClient('https://gitlab.example', 'fixture', async (url, request) => {
      assert.equal(url.pathname, '/api/v4/user');
      assert.equal(request.headers['private-token'], 'fixture');
      return Response.json({}, { headers });
    }).rateLimit();
  const limit = { 'RateLimit-Limit': '100' };
  assert.deepEqual(await usage({ ...limit, 'RateLimit-Remaining': '25' }), {
    used: 75,
    total: 100,
  });
  await assert.rejects(usage(limit), /rate limit headers/);
  await assert.rejects(
    usage({ ...limit, 'RateLimit-Remaining': '101' }),
    /remaining/
  );
});
describe('GitLab feature parity', () => {
  it('runs fleet process scripts in bounded unprivileged native job pods', () => {
    const pool = validateConfig(
      input({ containerMode: 'process', runnerImage: 'node:24-alpine' })
    ).pools.ci;
    const values = gitlabValues(pool);
    assert.equal(pool.containerMode, 'process');
    assert.match(values.runners.config, /executor = "kubernetes"/);
    assert.match(values.runners.config, /image = "node:24-alpine"/);
    assert.match(values.runners.config, /privileged = false/);
    assert.match(values.runners.config, /allow_privilege_escalation = false/);
    assert.match(values.runners.config, /cpu_request = "[0-9]+m"/);
    assert.match(values.runners.config, /automountServiceAccountToken/);
    assert.equal(values.volumes, undefined);
    assert.equal(values.runners.config.includes('[runners.docker]'), false);
    assert.throws(
      () =>
        validateConfig(input({ containerMode: 'process', isolation: 'job' })),
      /job isolation/i
    );
  });

  it('uses exact tags while keeping GitHub label matching case insensitive', () => {
    assert.equal(matchesLabels(['Build'], ['build']), true);
    assert.equal(
      matchesLabels(['Build'], ['build'], {
        implicit: false,
        caseSensitive: true,
      }),
      false
    );
    assert.equal(
      matchesLabels(['linux'], ['linux'], {
        implicit: false,
        caseSensitive: true,
      }),
      true
    );
    assert.equal(
      sameLabels(['Build'], ['build'], { caseSensitive: true }),
      false
    );
    assert.equal(sameLabels(['Build'], ['build']), true);
    assert.equal(matchesLabels([], ['build'], { caseSensitive: true }), false);
  });

  it('renders independent class identities and requests on k3s', () => {
    const config = validateConfig({
      ...input({
        cpus: 6,
        memoryMiB: 12288,
        classes: {
          light: {
            cpuMillis: 500,
            memoryMiB: 1024,
            gitlabRunnerId: 43,
            credentialsEnv: 'LIGHT_TOKEN',
            priority: 100,
            cpuLimit: 1000,
          },
          heavy: {
            cpuMillis: 2000,
            memoryMiB: 4096,
            gitlabRunnerId: 44,
            credentialsEnv: 'HEAVY_TOKEN',
            priority: 200,
          },
        },
      }),
      cluster: { kind: 'k3s', server: 'node-1', agents: ['node-2'] },
    });
    const pool = config.pools.ci;
    assert.equal(pool.profile, 'k3s');
    const entries = gitlabPools(pool);
    assert.deepEqual(
      entries.map((entry) => entry.gitlabRunnerId),
      [43, 44]
    );
    assert.deepEqual(
      entries.map((entry) => entry.credentialsEnv),
      ['LIGHT_TOKEN', 'HEAVY_TOKEN']
    );
    const releases = gitlabReleases(pool);
    assert.deepEqual(
      releases.map((release) => release.values.runners.secret),
      ['hive-ci-light-auth', 'hive-ci-heavy-auth']
    );
    assert.match(releases[1].values.runners.config, /executor = "kubernetes"/);
    assert.match(
      releases[1].values.runners.config,
      /memory_request = "4096Mi"/
    );
    assert.match(
      releases[1].values.runners.config,
      /priority_class_name = "hive-ci-heavy"/
    );
    assert.equal(gitlabReleases(pool, true)[0].values.replicas, 0);
    assert.equal(JSON.stringify(releases).includes('glrt-'), false);
    assert.match(releases[0].values.runners.config, /cpu_request = "500m"/);
    assert.match(releases[0].values.runners.config, /cpu_limit = "1000m"/);
    assert.match(releases[0].values.runners.config, /name = "spread"/);
    assert.notEqual(
      allocation(pool),
      allocation({
        ...pool,
        classes: {
          ...pool.classes,
          light: { ...pool.classes.light, gitlabRunnerId: 99 },
        },
      })
    );
    assert.throws(
      () =>
        validateConfig(
          input({
            classes: {
              light: {
                cpuMillis: 500,
                memoryMiB: 1024,
                gitlabRunnerId: 42,
                credentialsEnv: 'bad-token',
              },
            },
          })
        ),
      /token variable/
    );
    assert.throws(
      () =>
        validateConfig(
          input({
            classes: {
              light: {
                cpuMillis: 500,
                memoryMiB: 1024,
                gitlabRunnerId: 43,
                credentialsEnv: 'LIGHT',
              },
              heavy: {
                cpuMillis: 500,
                memoryMiB: 1024,
                gitlabRunnerId: 43,
                credentialsEnv: 'HEAVY',
              },
            },
          })
        ),
      /own runner ID/
    );
  });
});

describe('GitLab identity validation', () => {
  it('validates tag limits, required host bindings and persistent identity uniqueness', () => {
    const labels = Array.from({ length: 49 }, (_, i) => `tag${i}`);
    assert.equal(validateConfig(input({ labels })).pools.ci.labels.length, 50);
    assert.throws(
      () => validateConfig(input({ labels: [...labels, 'extra'] })),
      /50 tags/
    );
    assert.throws(
      () => validateConfig(input({ labels, hostLabel: true })),
      /50 tags/
    );
    assert.throws(
      () =>
        validateConfig({
          ...input({
            hostLabel: true,
            gitlabRunners: {
              one: { gitlabRunnerId: 1, credentialsEnv: 'ONE' },
            },
          }),
          cluster: { kind: 'k3s', server: 'one', agents: ['two'] },
        }),
      /Missing GitLab runner identity for host two/
    );
    assert.throws(
      () =>
        validateConfig({
          version: 1,
          persistentPools: {
            ci: {
              platform: 'gitlab',
              scope: 'team/project',
              version: '18.6.1',
              sha256: 'a'.repeat(64),
              hostLabel: true,
              gitlabRunners: {
                one: { gitlabRunnerId: 1, credentialsEnv: 'ONE' },
                two: { gitlabRunnerId: 1, credentialsEnv: 'TWO' },
              },
            },
          },
        }),
      /own runner ID/
    );
  });
});

describe('GitLab deployment adapters', () => {
  it('preserves native lifecycle idempotence and safely observes Docker jobs', () => {
    execFileSync(
      'python3',
      ['-B', 'experiments/local-workers/gitlab-operations-test.py'],
      { stdio: 'pipe' }
    );
  });
  it('installs the GitLab manager on the built k3s cluster', async () => {
    const config = {
      ...input(),
      cluster: { kind: 'k3s', server: 'one', agents: ['two'] },
    };
    const calls = [];
    const count = await deploy(config, {
      inventory: {
        one: { pool: 'ci', ip: '192.0.2.1' },
        two: { pool: 'ci', ip: '192.0.2.2' },
      },
      cluster: async () => calls.push('cluster'),
      host: async (pool, target) =>
        calls.push([pool.platform, target.machine, target.nodes]),
    });
    assert.equal(count, 2);
    assert.deepEqual(calls, ['cluster', ['gitlab', 'one', ['one', 'two']]]);
  });

  it('refuses case-mismatched remote tags before executing Ansible', async () => {
    const pool = validateConfig(input({ labels: ['Build'] })).pools.ci;
    await assert.rejects(
      gitlabRunnerAuth(
        pool,
        {
          env: {
            HIVE_GITLAB_RUNNER_TOKEN: 'glrt-fixture',
            HIVE_GITLAB_TOKEN: 'fixture',
          },
          fetcher,
        },
        { ip: '192.0.2.1' }
      ),
      /configured tag/
    );
  });

  it('renders every included GitLab deployment asset', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gitlab-render-'));
    try {
      await renderInfrastructure(input(), directory);
      // Included tasks are shipped alongside the generated playbooks.
      const files = execFileSync(
        'find',
        [directory, '-name', 'gitlab-release.yml'],
        { encoding: 'utf8' }
      ).trim();
      assert.ok(files);
      assert.match(
        await readFile(files, 'utf8'),
        /release.values.runners.secret/
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('uses a protected, pinned persistent GitLab manager and keeps tokens out of variables', async () => {
    const pool = validateConfig({
      version: 1,
      persistentPools: {
        ci: {
          kind: 'persistent',
          platform: 'gitlab',
          scope: 'team/project',
          gitlabRunnerId: 42,
          label: 'ci',
          version: '18.6.1',
          sha256: { amd64: 'a'.repeat(64) },
          count: 2,
        },
      },
    }).persistentPools.ci;
    let observed;
    await persistentHost({
      env: {
        HIVE_GITLAB_TOKEN: 'fixture',
        HIVE_GITLAB_RUNNER_TOKEN: 'glrt-fixture',
      },
      fetcher,
      run: async (command, args, options) => {
        if (command === 'ansible-playbook') {
          observed = { args, options };
        }
        return '';
      },
    })(pool, { name: 'ci', machine: 'one', prefix: 'hive', ip: '192.0.2.1' });
    assert.ok(
      observed.args.some((arg) => arg.endsWith('gitlab-persistent.yml'))
    );
    assert.equal(observed.options.env.HIVE_PERSISTENT_TOKEN, 'glrt-fixture');
    assert.equal(observed.args.join(' ').includes('glrt-fixture'), false);
  });

  it('configures persistent shell/Docker managers and preserves config while busy', () => {
    const output = execFileSync(
      'python3',
      [
        '-c',
        `
import importlib.util, tempfile, sys
sys.dont_write_bytecode = True
from pathlib import Path
module_spec = importlib.util.spec_from_file_location('runner', 'src/assets/ansible/gitlab-persistent.py')
m = importlib.util.module_from_spec(module_spec)
module_spec.loader.exec_module(m)
spec = dict(count=2,instancePrefix='hive-ci-one',gitlabUrl='https://gitlab.example',containerMode='process',slice='system-ci.slice',binary='/cache/runner',waitSeconds=0,pollSeconds=1)
assert 'executor = "shell"' in m.config_text(spec, 'fixture')
assert 'concurrent = 2' in m.config_text(spec, 'fixture')
spec.update(containerMode='hostDocker',runnerImage='alpine:3.25.1',cgroupParent='system-ci.slice',gitlabRunnerId=42)
assert 'cgroup_parent = "system-ci.slice"' in m.config_text(spec, 'fixture')
assert 'KillSignal=SIGQUIT' in m.service_text(spec, '/data')
assert 'SendSIGKILL=no' in m.service_text(spec, '/data')
with tempfile.TemporaryDirectory() as directory:
    m.BASE = Path(directory) / 'data'
    m.UNITS = Path(directory) / 'units'
    m.UNITS.mkdir()
    slot = m.BASE / spec['instancePrefix']
    slot.mkdir(parents=True)
    (slot / 'config.toml').write_text('old config')
    (m.UNITS / ('hive-gitlab-' + spec['instancePrefix'] + '.service')).write_text('old unit')
    m.systemctl = lambda *args: 'deactivating'
    try: m.converge(spec, 'fixture')
    except RuntimeError as error: assert 'still draining' in str(error)
    else: raise AssertionError('busy manager was modified')
    assert (slot / 'config.toml').read_text() == 'old config'
print('ok')
`,
      ],
      { encoding: 'utf8' }
    );
    assert.equal(output.trim(), 'ok');
  });

  it('keeps bounded, tokenless Kubernetes jobs and graceful shutdown', () => {
    const values = gitlabValues(validateConfig(input()).pools.ci);
    assert.equal(values.unregisterRunners, false);
    assert.match(values.runners.config, /automountServiceAccountToken/);
    assert.match(
      values.deploymentLifecycle.preStop.exec.command.at(-1),
      /kill -QUIT/
    );
  });
});
