import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'test-anywhere';
import {
  arcScaleSets,
  arcValues,
  hostDockerEntrypoint,
  rewriteJitWorkFolder,
  runnerHost,
  scaleSets,
} from '../src/arc.js';
import {
  autoMax,
  mostAllocatedScheduler,
  perNode,
  priorityClasses,
  schedulerConfiguration,
} from '../src/classes.js';
import { clusterConfig } from '../src/cluster.js';
import { loadConfig, validateConfig } from '../src/config.js';
import { capacityPlan, deploy } from '../src/infrastructure.js';
import { k3sCluster, k3sInventory, k3sVariables } from '../src/k3s.js';
import { formatNotation, parseNotation, readData } from '../src/notation.js';

const example = 'examples/hive-runners/k3s-classes.lino';

function fleet(pool, cluster) {
  return {
    version: 1,
    ...(cluster === undefined
      ? {
          cluster: {
            kind: 'k3s',
            server: 'node-1',
            agents: ['node-2', 'node-3', 'node-4'],
          },
        }
      : cluster
        ? { cluster }
        : {}),
    pools: { ci: { scope: 'org/repo', cpus: 6, memoryMiB: 12288, ...pool } },
  };
}

describe('runner classes', () => {
  it('derives max auto from the node allocatable resources', async () => {
    const config = await loadConfig(example);
    const { light, heavy } = config.pools.ci.classes;
    // (6000 - 1200) / 1000 = 4 light jobs and (12288 - 1280) / 6144 = 1
    // heavy job per node, over four nodes.
    assert.equal(light.max, 16);
    assert.equal(light.autoMax, 16);
    assert.equal(heavy.max, 4);
    assert.equal(heavy.scaleSet, 'ci-heavy');
    assert.equal(heavy.priorityClassName, 'hive-ci-heavy');
    assert.deepEqual(heavy.labels, ['ci-heavy', 'linux-docker', 'heavy']);
    assert.deepEqual(light.labels, ['ci-light', 'linux-docker']);
    const node = { cpuMillis: 6000, memoryMiB: 12288, diskMiB: 102400 };
    const overhead = { cpuMillis: 0, memoryMiB: 0, diskMiB: 0 };
    assert.equal(perNode(node, light, overhead), 4);
    assert.equal(autoMax([node, node], heavy, overhead), 2);
  });

  it('round-trips the example through Links Notation', async () => {
    const raw = await readData(example);
    const encoded = parseNotation(formatNotation(raw));
    assert.deepEqual(validateConfig(encoded), validateConfig(raw));
    const plan = capacityPlan(await loadConfig(example));
    assert.deepEqual(plan.ci.minimum, {
      cpuMillis: 6000,
      memoryMiB: 12288,
      diskMiB: 102400,
      gpus: 0,
    });
    assert.equal(plan.ci.classes.light.max, 16);
    assert.equal(plan.ci.classes.heavy.cpuLimit, 4000);
    assert.equal(plan.ci.classes.heavy.priority, 100);
  });

  it('rejects classes that cannot fit, explicit max above auto and min above max', () => {
    assert.throws(
      () =>
        validateConfig(
          fleet({ classes: { huge: { cpuMillis: 9000, memoryMiB: 1024 } } })
        ),
      /Class huge of pool ci fits on no node/
    );
    assert.throws(
      () =>
        validateConfig(
          fleet({
            classes: { light: { cpuMillis: 1000, memoryMiB: 1024, max: 17 } },
          })
        ),
      /max \(auto is 16\)/
    );
    assert.throws(
      () =>
        validateConfig(
          fleet({
            classes: { light: { cpuMillis: 1000, memoryMiB: 1024, min: 20 } },
          })
        ),
      /min 20 above its max 16 \(computed from node allocatable\)/
    );
    assert.throws(
      () =>
        validateConfig(
          fleet({ classes: { Bad: { cpuMillis: 1000, memoryMiB: 1024 } } })
        ),
      /Invalid runner class name Bad/
    );
    assert.throws(
      () =>
        validateConfig(
          fleet({
            classes: {
              light: { cpuMillis: 1000, memoryMiB: 1024, cpuLimit: 500 },
            },
          })
        ),
      /cpuLimit/
    );
  });

  it('keeps the equal split when a pool declares no classes', () => {
    const config = validateConfig(fleet({}, null));
    assert.equal(config.pools.ci.classes, undefined);
    assert.equal(config.cluster, undefined);
    const [set] = scaleSets(config.pools.ci);
    assert.equal(set.name, 'ci');
    assert.equal(set.release, 'hive-pool');
    assert.equal(set.max, config.pools.ci.capacity);
    const values = arcValues(config.pools.ci);
    assert.equal(values.template.spec.priorityClassName, undefined);
    assert.equal(values.scaleSetLabels, undefined);
    assert.equal(
      values.template.spec.containers[0].resources.limits.cpu,
      values.template.spec.containers[0].resources.requests.cpu
    );
  });
});

describe('runner class scheduling and labels', () => {
  it('creates non-preempting priority classes and class scale sets', async () => {
    const pool = (await loadConfig(example)).pools.ci;
    const classes = priorityClasses(pool);
    assert.deepEqual(
      classes.map(({ metadata, value, preemptionPolicy }) => [
        metadata.name,
        value,
        preemptionPolicy,
      ]),
      [
        ['hive-ci-light', 10, 'Never'],
        ['hive-ci-heavy', 100, 'Never'],
      ]
    );
    const releases = arcScaleSets(pool, 'node-1', false, {
      nodes: ['node-1', 'node-2', 'node-3', 'node-4'],
    });
    assert.deepEqual(
      releases.map(({ release, name }) => [release, name]),
      [
        ['hive-pool-light', 'ci-light'],
        ['hive-pool-heavy', 'ci-heavy'],
      ]
    );
    const heavy = releases[1].values;
    assert.equal(heavy.runnerScaleSetName, 'ci-heavy');
    assert.deepEqual(heavy.scaleSetLabels, ['linux-docker', 'heavy']);
    assert.equal(heavy.minRunners, 0);
    assert.equal(heavy.maxRunners, 4);
    assert.equal(heavy.template.spec.priorityClassName, 'hive-ci-heavy');
    assert.equal(heavy.template.spec.schedulerName, mostAllocatedScheduler);
    assert.deepEqual(heavy.template.spec.containers[0].resources, {
      requests: {
        cpu: '2000m',
        memory: '6144Mi',
        'ephemeral-storage': '512Mi',
      },
      limits: {
        cpu: '4000m',
        memory: '6144Mi',
        'ephemeral-storage': '512Mi',
      },
    });
    const light = releases[0].values.template.spec.containers[0].resources;
    assert.equal(light.limits.cpu, undefined);
    assert.equal(light.limits.memory, light.requests.memory);
    const drained = arcScaleSets(pool, 'node-1', true);
    assert.ok(
      drained.every(
        ({ values }) => values.maxRunners === 0 && !values.minRunners
      )
    );
  });

  it('splits hostLabel scale sets per k3s node and adds the machine label on Minikube', () => {
    const k3s = validateConfig(
      fleet({ hostLabel: true, containerMode: 'hostDocker' })
    ).pools.ci;
    const sets = scaleSets(k3s, { nodes: ['node-1', 'node-2'] });
    assert.deepEqual(
      sets.map(({ name, labels, node }) => [name, labels, node]),
      [
        ['ci-node-1', ['ci-node-1', 'ci', 'node-1'], 'node-1'],
        ['ci-node-2', ['ci-node-2', 'ci', 'node-2'], 'node-2'],
      ]
    );
    const uneven = scaleSets(
      { ...k3s, capacity: 3, warmRunners: 1 },
      { nodes: ['node-1', 'node-2'] }
    );
    assert.deepEqual(
      uneven.map(({ min, max }) => [min, max]),
      [
        [1, 2],
        [0, 1],
      ]
    );
    const values = arcValues(k3s, undefined, false, sets[1]);
    assert.deepEqual(values.template.spec.nodeSelector, {
      'kubernetes.io/hostname': 'node-2',
    });
    const minikube = validateConfig(fleet({ hostLabel: true }, null)).pools.ci;
    assert.deepEqual(scaleSets(minikube, { machine: 'box-1' })[0].labels, [
      'ci',
      'box-1',
    ]);
  });

  it('requires ARC 0.14.0 or newer for scaleSetLabels', () => {
    assert.throws(
      () =>
        validateConfig(
          fleet({ labels: ['linux-docker'], arcVersion: '0.13.1' }, null)
        ),
      /need ARC chart 0.14.0 or newer/
    );
    assert.throws(
      () =>
        validateConfig(fleet({ hostLabel: true, arcVersion: '0.9.3' }, null)),
      /scaleSetLabels/
    );
    validateConfig(
      fleet({ labels: ['linux-docker'], arcVersion: '0.14.0' }, null)
    );
    validateConfig(fleet({ arcVersion: '0.9.3' }, null));
  });

  it('accepts overlapping class labels only with distinct priorities', () => {
    const classes = (priority) => ({
      labels: ['linux-docker'],
      classes: {
        light: { cpuMillis: 1000, memoryMiB: 1024, priority: 1 },
        heavy: { cpuMillis: 2000, memoryMiB: 2048, priority },
      },
    });
    validateConfig(fleet(classes(2)));
    assert.throws(() => validateConfig(fleet(classes(1))), /priorit/);
  });

  it('refuses packing without its scheduler and GitLab classes without identities', () => {
    assert.throws(
      () =>
        validateConfig(
          fleet({
            packing: 'mostAllocated',
            classes: { light: { cpuMillis: 1000, memoryMiB: 1024 } },
          })
        ),
      /needs a k3s cluster with \(scheduler mostAllocated\)/
    );
    assert.throws(
      () => validateConfig(fleet({ packing: 'mostAllocated' }, null)),
      /declare classes/
    );
    assert.throws(
      () =>
        validateConfig(
          fleet(
            {
              scope: 'group/project',
              platform: 'gitlab',
              gitlabRunnerId: 42,
              classes: { light: { cpuMillis: 1000, memoryMiB: 1024 } },
            },
            null
          )
        ),
      /GitLab class runner ID/
    );
  });
});

it('installs the selected class request and priority in Kubernetes job pods', async () => {
  const { pools } = validateConfig(
    fleet({
      containerMode: 'kubernetes-novolume',
      classes: {
        light: { cpuMillis: 500, memoryMiB: 1536, priority: 100 },
        heavy: { cpuMillis: 1000, memoryMiB: 3072, priority: 200 },
      },
    })
  );
  const host = runnerHost({
    env: { HIVE_GITHUB_TOKEN: 'fixture' },
    fetcher: () => globalThis.Response.json({ private: true }),
    run: async (_command, args) => {
      const { hive_arc_job_policies: policies, hive_arc_scale_sets: sets } =
        JSON.parse(await readFile(args.at(-1).slice(1), 'utf8'));
      assert.deepEqual(
        sets.map(
          ({ values }) => values.template.spec.volumes[0].configMap.name
        ),
        policies.map(({ name }) => name)
      );
      assert.deepEqual(
        policies.map(({ template: { spec } }) => {
          const { requests, limits } = spec.containers[0].resources;
          return [
            spec.priorityClassName,
            requests.cpu,
            requests.memory,
            limits.memory,
            limits.cpu,
          ];
        }),
        [
          ['hive-ci-light', '500m', '1536Mi', '1536Mi', undefined],
          ['hive-ci-heavy', '1000m', '3072Mi', '3072Mi', undefined],
        ]
      );
      return '';
    },
  });
  await host(pools.ci, { ip: '192.0.2.1', knownHosts: 'fixture key' });
});

describe('host Docker mode', () => {
  it('mounts the host socket and work root with the docker group', () => {
    const pool = validateConfig(
      fleet({ containerMode: 'hostDocker', dockerGid: 988 })
    ).pools.ci;
    const values = arcValues(pool);
    const { spec } = values.template;
    assert.equal(values.containerMode, undefined);
    assert.equal(spec.hostNetwork, true);
    assert.deepEqual(spec.securityContext.supplementalGroups, [988]);
    assert.equal(spec.securityContext.runAsUser, 1001);
    assert.deepEqual(
      spec.volumes.map(({ hostPath }) => hostPath),
      [
        { path: '/var/run/docker.sock', type: 'Socket' },
        { path: '/var/lib/hive-runners/work', type: 'Directory' },
        { path: '/usr/local/lib/hive-runners/bin', type: 'Directory' },
      ]
    );
    const [container] = spec.containers;
    assert.equal(container.securityContext.allowPrivilegeEscalation, false);
    assert.deepEqual(container.securityContext.capabilities, {
      drop: ['ALL'],
    });
    assert.equal(container.command[2], hostDockerEntrypoint);
    assert.equal(
      k3sVariables(validateConfig(fleet({})).cluster, pool).hive_docker_gid,
      988
    );
  });

  it('refuses hostDocker for paid pools and Minikube', () => {
    assert.throws(
      () => validateConfig(fleet({ containerMode: 'hostDocker' }, null)),
      /hostDocker needs a k3s cluster/
    );
    assert.throws(
      () =>
        validateConfig(
          fleet(
            {
              scope: 'group/project',
              platform: 'gitlab',
              gitlabRunnerId: 42,
              containerMode: 'hostDocker',
            },
            null
          )
        ),
      /hostDocker needs a k3s cluster/
    );
    assert.throws(
      () =>
        validateConfig({
          ...fleet({ containerMode: 'hostDocker', minMachines: 0 }),
          accounts: { buyer: { pool: 'ci', keyEnv: 'BUYER_KEY', rate: 2 } },
        }),
      /cannot use the host Docker daemon/
    );
  });

  it('rewrites the JIT work folder in base64 JSON', () => {
    const runner = { agentId: 7, WorkFolder: '_work' };
    const jit = Buffer.from(
      JSON.stringify({
        '.runner': Buffer.from(JSON.stringify(runner)).toString('base64'),
        '.credentials': 'e30=',
      })
    ).toString('base64');
    const files = JSON.parse(
      Buffer.from(
        rewriteJitWorkFolder(jit, '/var/lib/hive-runners/work/pod'),
        'base64'
      ).toString()
    );
    assert.equal(files['.credentials'], 'e30=');
    assert.deepEqual(
      JSON.parse(Buffer.from(files['.runner'], 'base64').toString()),
      { agentId: 7, WorkFolder: '/var/lib/hive-runners/work/pod' }
    );
  });

  it('runs the rewrite through the entrypoint before the runner starts', async () => {
    const pool = validateConfig(fleet({ containerMode: 'hostDocker' })).pools
      .ci;
    const [container] = arcValues(pool).template.spec.containers;
    const root = await mkdtemp(join(tmpdir(), 'hive-jit-'));
    try {
      await mkdir(join(root, 'externals/node20/bin'), { recursive: true });
      await symlink(process.execPath, join(root, 'externals/node20/bin/node'));
      await writeFile(
        join(root, 'run.sh'),
        '#!/bin/sh\nprintf %s "$ACTIONS_RUNNER_INPUT_JITCONFIG"',
        { mode: 0o700 }
      );
      const jit = Buffer.from(
        JSON.stringify({
          '.runner': Buffer.from('{"workFolder":"_work"}').toString('base64'),
        })
      ).toString('base64');
      const env = Object.fromEntries(
        container.env
          .filter(({ value }) => value)
          .map(({ name, value }) => [name, value])
      );
      const script = container.command[2].replaceAll('/home/runner', root);
      const output = execFileSync('/bin/sh', ['-c', script], {
        env: {
          ...env,
          PATH: process.env.PATH,
          HIVE_WORK_ROOT: root,
          POD_NAME: 'ci-light-abc',
          ACTIONS_RUNNER_INPUT_JITCONFIG: jit,
        },
      }).toString();
      const files = JSON.parse(Buffer.from(output, 'base64').toString());
      assert.deepEqual(
        JSON.parse(Buffer.from(files['.runner'], 'base64').toString()),
        { workFolder: join(root, 'ci-light-abc') }
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

const nodes = {
  'node-1': { pool: 'ci', ip: '192.0.2.1', knownHosts: 'node-1 key' },
  'node-2': { pool: 'ci', ip: '192.0.2.2', user: 'ops' },
  'node-3': { pool: 'ci', ip: '192.0.2.3' },
  'node-4': { pool: 'ci', ip: '192.0.2.4', knownHosts: 'node-4 key' },
};

describe('k3s cluster configuration', () => {
  it('validates the cluster section', () => {
    assert.deepEqual(clusterConfig(undefined), { kind: 'minikube', nodes: 1 });
    assert.deepEqual(clusterConfig({ kind: 'k3s', server: 'a' }), {
      kind: 'k3s',
      server: 'a',
      agents: [],
      nodes: 1,
      scheduler: 'default',
    });
    assert.throws(
      () => clusterConfig({ kind: 'k3s', server: ['a', 'b'] }),
      /exactly one server/
    );
    assert.throws(
      () => clusterConfig({ kind: 'k3s', server: 'a', agents: ['a'] }),
      /distinct/
    );
    assert.throws(
      () => clusterConfig({ kind: 'k3s', server: 'a', version: 'v1.36.7' }),
      /Pin k3s versions/
    );
    assert.throws(
      () =>
        clusterConfig({ kind: 'k3s', server: 'a', version: 'v1.36.7+k3s1' }),
      /SHA-256/
    );
    assert.throws(() => clusterConfig({ kind: 'kind' }), /minikube or k3s/);
    assert.throws(
      () =>
        validateConfig({
          ...fleet({}),
          pools: { a: { scope: 'o/a' }, b: { scope: 'o/b' } },
        }),
      /serves one pool/
    );
    assert.throws(
      () =>
        validateConfig(
          fleet({
            scope: 'my-org',
            selectedRepositories: ['one'],
            maxMachines: 2,
          })
        ),
      /serves one pool with maxMachines 1/
    );
    const gitlab = validateConfig(
      fleet({
        scope: 'group/project',
        platform: 'gitlab',
        gitlabRunnerId: 42,
      })
    );
    assert.equal(gitlab.pools.ci.profile, 'k3s');
  });

  it('builds the inventory and playbook variables', async () => {
    const config = await loadConfig(example);
    const inventory = k3sInventory(config.cluster, nodes);
    assert.deepEqual(inventory.all.children.server.hosts, {
      'node-1': { ansible_host: '192.0.2.1', ansible_user: 'root' },
    });
    assert.deepEqual(Object.keys(inventory.all.children.agents.hosts), [
      'node-2',
      'node-3',
      'node-4',
    ]);
    assert.equal(
      inventory.all.children.agents.hosts['node-2'].ansible_user,
      'ops'
    );
    assert.throws(
      () => k3sInventory(config.cluster, { 'node-1': nodes['node-1'] }),
      /Inventory lacks k3s node node-2/
    );
    const variables = k3sVariables(config.cluster, config.pools.ci);
    assert.equal(variables.hive_container_mode, 'hostDocker');
    assert.equal(variables.hive_work_root, '/var/lib/hive-runners/work');
    assert.deepEqual(variables.hive_minimum, capacityPlan(config).ci.minimum);
    assert.deepEqual(variables.hive_scheduler_config, schedulerConfiguration());
    assert.equal(
      variables.hive_scheduler_config.profiles[1].schedulerName,
      mostAllocatedScheduler
    );
    assert.equal(variables.hive_k3s_version, undefined);
  });
});

describe('k3s cluster operations', () => {
  it('runs the k3s playbook with the deploy or reset tag', async () => {
    const config = await loadConfig(example);
    const calls = [];
    const build = k3sCluster({
      env: {},
      run: async (command, args) => {
        calls.push([command, args]);
        return '';
      },
    });
    assert.equal(await build(config.cluster, config.pools.ci, nodes), 4);
    await build(config.cluster, config.pools.ci, nodes, 'reset');
    assert.equal(calls[0][0], 'ansible-playbook');
    assert.ok(calls[0][1].some((arg) => arg.endsWith('k3s.yml')));
    assert.ok(calls[0][1].includes('deploy'));
    assert.ok(calls[1][1].includes('reset'));
    await assert.rejects(
      build(config.cluster, config.pools.ci, nodes, 'destroy'),
      /Invalid k3s operation/
    );
  });

  it('builds the cluster before it installs ARC once on the server', async () => {
    const input = await loadConfig(example);
    const order = [];
    const count = await deploy(input, {
      inventory: nodes,
      env: {},
      cluster: async (cluster, pool, machines) => {
        order.push(['cluster', cluster.server, pool.label, machines]);
      },
      host: async (pool, machine) => {
        order.push(['host', pool.label, machine]);
      },
    });
    assert.equal(count, 4);
    assert.deepEqual(order[0].slice(0, 3), ['cluster', 'node-1', 'ci']);
    assert.deepEqual(order[1], [
      'host',
      'ci',
      {
        ip: '192.0.2.1',
        user: undefined,
        knownHosts: 'node-1 key',
        machine: 'node-1',
        nodes: ['node-1', 'node-2', 'node-3', 'node-4'],
        group: 'node-1',
      },
    ]);
    await assert.rejects(
      deploy(input, {
        inventory: { 'node-1': nodes['node-1'] },
        env: {},
        cluster: async () => {},
        host: async () => {},
      }),
      /must list exactly the k3s nodes node-1, node-2, node-3, node-4/
    );
  });
});
