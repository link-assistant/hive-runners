import { isIP } from 'node:net';
import { fileURLToPath, URL } from 'node:url';
import { match, projectPool, requireValue } from './config.js';
import { githubRunnerAuth } from './github.js';
import {
  gitlabRunnerAuth,
  gitlabValues,
  gitlabReleases,
  gitlabPools,
} from './gitlab.js';
import { runProcess } from './process.js';
import {
  mostAllocatedScheduler,
  priorityClasses,
  runnerClasses,
} from './classes.js';
import { k8sResources, machineResources, sizing } from './resources.js';
import { runPlaybook } from './playbook.js';

export const playbook = fileURLToPath(
  new URL('./assets/ansible/arc.yml', import.meta.url)
);
export const gitlabPlaybook = fileURLToPath(
  new URL('./assets/ansible/gitlab.yml', import.meta.url)
);

const runnerUser = { runAsNonRoot: true, runAsUser: 1001, runAsGroup: 1001 };
const seccomp = { seccompProfile: { type: 'RuntimeDefault' } };

/** Host directory that holds hostDocker job workspaces, one per runner pod. */
export const hostWorkRoot = '/var/lib/hive-runners/work';

/**
 * Point the runner's work folder at a per-pod directory on the host so the
 * host Docker daemon resolves the same bind-mount paths the runner passes.
 * The JIT configuration is base64 JSON whose `.runner` entry is base64 JSON.
 */
export function rewriteJitWorkFolder(jitConfig, workFolder) {
  const files = JSON.parse(Buffer.from(jitConfig, 'base64').toString('utf8'));
  const runner = JSON.parse(
    Buffer.from(files['.runner'], 'base64').toString('utf8')
  );
  const key = Object.hasOwn(runner, 'WorkFolder') ? 'WorkFolder' : 'workFolder';
  runner[key] = workFolder;
  files['.runner'] = Buffer.from(JSON.stringify(runner)).toString('base64');
  return Buffer.from(JSON.stringify(files)).toString('base64');
}

// The runner image ships Node.js for JavaScript actions; the entrypoint runs
// `rewriteJitWorkFolder` with it before it starts the runner.
const jitRewrite = `${rewriteJitWorkFolder.toString()}
process.stdout.write(rewriteJitWorkFolder(
  process.env.ACTIONS_RUNNER_INPUT_JITCONFIG, process.env.HIVE_RUNNER_WORK
));`;

export const hostDockerEntrypoint = [
  'set -eu',
  'work="$HIVE_WORK_ROOT/$POD_NAME"',
  'mkdir -p "$work"',
  'node="$(ls -d /home/runner/externals/node*/bin/node | sort -V | tail -n 1)"',
  'ACTIONS_RUNNER_INPUT_JITCONFIG="$(HIVE_RUNNER_WORK="$work" "$node" -e "$HIVE_JIT_REWRITE")"',
  'export ACTIONS_RUNNER_INPUT_JITCONFIG',
  'unset HIVE_JIT_REWRITE',
  'HIVE_REAL_DOCKER="$(command -v docker)"',
  'export HIVE_REAL_DOCKER',
  'export PATH="/opt/hive/bin:$PATH" HIVE_JOB_STATE="$work/.hive-job"',
  'exec flock --shared "$work/.hive-live" /home/runner/run.sh',
].join('\n');

function hostDockerSpec(pool) {
  return {
    hostNetwork: true,
    dnsPolicy: 'ClusterFirstWithHostNet',
    securityContext: {
      ...runnerUser,
      ...seccomp,
      supplementalGroups: [pool.dockerGid],
    },
    volumes: [
      {
        name: 'docker-socket',
        hostPath: { path: '/var/run/docker.sock', type: 'Socket' },
      },
      { name: 'work', hostPath: { path: hostWorkRoot, type: 'Directory' } },
      {
        name: 'host-operations',
        hostPath: {
          path: '/usr/local/lib/hive-runners/bin',
          type: 'Directory',
        },
      },
    ],
  };
}

function hostDockerContainer(pool) {
  return {
    command: ['/bin/bash', '-c', hostDockerEntrypoint],
    env: [
      { name: 'DOCKER_HOST', value: 'unix:///var/run/docker.sock' },
      { name: 'HIVE_WORK_ROOT', value: hostWorkRoot },
      { name: 'HIVE_JIT_REWRITE', value: jitRewrite },
      { name: 'HIVE_CGROUP_PARENT', value: pool.cgroupParent ?? '' },
      {
        name: 'ACTIONS_RUNNER_HOOK_JOB_STARTED',
        value: '/opt/hive/bin/job-start',
      },
      {
        name: 'POD_NAME',
        valueFrom: { fieldRef: { fieldPath: 'metadata.name' } },
      },
    ],
    volumeMounts: [
      { name: 'docker-socket', mountPath: '/var/run/docker.sock' },
      { name: 'work', mountPath: hostWorkRoot },
      { name: 'host-operations', mountPath: '/opt/hive/bin', readOnly: true },
    ],
  };
}

function jobPolicyName(set) {
  return set.priorityClassName || set.node
    ? `hive-job-policy-${set.name}`
    : 'hive-job-policy';
}

function podSpec(pool, set, kubernetes, docker) {
  if (pool.containerMode === 'hostDocker') {
    return hostDockerSpec(pool);
  }
  return {
    securityContext: docker
      ? { fsGroup: 123, supplementalGroups: [123] }
      : { ...runnerUser, ...seccomp },
    ...(kubernetes
      ? {
          volumes: [
            {
              name: 'hive-job-policy',
              configMap: { name: jobPolicyName(set) },
            },
          ],
        }
      : {}),
  };
}

function containerExtras(pool, kubernetes) {
  if (pool.containerMode === 'hostDocker') {
    return hostDockerContainer(pool);
  }
  return kubernetes
    ? {
        env: [
          {
            name: 'ACTIONS_RUNNER_CONTAINER_HOOK_TEMPLATE',
            value: '/etc/hive-job-policy/pod.yaml',
          },
        ],
        volumeMounts: [
          {
            name: 'hive-job-policy',
            mountPath: '/etc/hive-job-policy',
            readOnly: true,
          },
        ],
      }
    : {};
}

function runnerResources(set, kubernetes) {
  const resources = k8sResources(
    kubernetes
      ? { cpuMillis: 100, memoryMiB: 192, diskMiB: 256, gpus: 0 }
      : set.job
  );
  // Pools without classes keep their historical CPU limit equal to the request.
  if (kubernetes || set.cpuLimit === undefined) {
    return resources;
  }
  // Memory limit equals the request; the CPU limit is optional.
  const limits = { ...resources.limits };
  delete limits.cpu;
  return {
    requests: resources.requests,
    limits: set.cpuLimit ? { ...limits, cpu: `${set.cpuLimit}m` } : limits,
  };
}

/**
 * The runner label sets ARC registers for a pool: one per class, or the pool
 * itself. With `hostLabel` on a k3s cluster every node gets its own set.
 */
export function scaleSets(pool, { machine, nodes = [] } = {}) {
  const sets = pool.classes
    ? runnerClasses(pool).map((runnerClass) => ({
        name: runnerClass.scaleSet,
        release: `hive-pool-${runnerClass.name}`,
        labels: runnerClass.labels,
        hostLabel: runnerClass.hostLabel,
        job: runnerClass.job,
        cpuLimit: runnerClass.cpuLimit ?? null,
        min: runnerClass.min,
        max: runnerClass.max,
        priorityClassName: runnerClass.priorityClassName,
      }))
    : [
        {
          name: pool.label,
          release: 'hive-pool',
          labels: pool.labels ?? [pool.label],
          hostLabel: pool.hostLabel ?? false,
          job: pool.job,
          cpuLimit: undefined,
          min: pool.warmRunners,
          max: pool.capacity,
        },
      ];
  return sets.flatMap((set) => {
    if (!set.hostLabel) {
      return [set];
    }
    if (nodes.length === 0) {
      return [
        { ...set, labels: machine ? [...set.labels, machine] : set.labels },
      ];
    }
    const share = (total, index) =>
      Math.floor(total / nodes.length) + Number(index < total % nodes.length);
    return nodes.map((node, index) => ({
      ...set,
      name: `${set.name}-${node}`,
      release: `${set.release}-${node}`,
      labels: [`${set.name}-${node}`, ...set.labels, node],
      node,
      min: pool.classes
        ? share(set.min, index)
        : Math.ceil(set.min / nodes.length),
      max: pool.classes
        ? share(set.max, index)
        : Math.ceil(set.max / nodes.length),
    }));
  });
}

function runnerPlacement(pool, set) {
  return {
    ...(set.priorityClassName
      ? { priorityClassName: set.priorityClassName }
      : {}),
    ...(pool.packing === 'mostAllocated'
      ? { schedulerName: mostAllocatedScheduler }
      : {}),
    ...(set.node
      ? { nodeSelector: { 'kubernetes.io/hostname': set.node } }
      : {}),
    ...(pool.profile === 'k3s' && pool.packing !== 'mostAllocated' && !set.node
      ? {
          topologySpreadConstraints: [
            {
              maxSkew: 1,
              topologyKey: 'kubernetes.io/hostname',
              whenUnsatisfiable: 'ScheduleAnyway',
              labelSelector: {
                matchLabels: { 'hive-runners.net/scale-set': set.name },
              },
            },
          ],
        }
      : {}),
  };
}

export function arcValues(
  pool,
  group,
  drained = false,
  set = scaleSets(pool)[0]
) {
  const kubernetes = pool.containerMode === 'kubernetes-novolume';
  const docker = pool.containerMode === 'dind';
  const extraLabels = (set.labels ?? []).filter((label) => label !== set.name);
  requireValue(
    set.name.length <= 45,
    `Runner scale set name ${set.name} exceeds 45 characters`
  );
  return {
    githubConfigUrl: `https://github.com/${pool.scope}`,
    githubConfigSecret: 'hive-arc-auth',
    runnerScaleSetName: set.name,
    ...(extraLabels.length ? { scaleSetLabels: extraLabels } : {}),
    ...(group ? { runnerGroup: group } : {}),
    ...(kubernetes || docker
      ? { containerMode: { type: pool.containerMode } }
      : {}),
    minRunners: drained ? 0 : set.min,
    maxRunners: drained ? 0 : set.max,
    controllerServiceAccount: {
      namespace: 'hive-system',
      name: 'hive-arc-gha-rs-controller',
    },
    template: {
      metadata: {
        labels: {
          'hive-runners.net/workload': 'runner',
          'hive-runners.net/scale-set': set.name,
        },
      },
      spec: {
        automountServiceAccountToken: kubernetes,
        ...runnerPlacement(pool, set),
        ...podSpec(pool, set, kubernetes, docker),
        containers: [
          {
            name: 'runner',
            image: pool.runnerImage ?? 'ghcr.io/actions/actions-runner:latest',
            command: ['/home/runner/run.sh'],
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ['ALL'] },
              ...(docker ? { ...runnerUser, ...seccomp } : {}),
            },
            resources: runnerResources(set, kubernetes),
            ...containerExtras(pool, kubernetes),
          },
        ],
      },
    },
  };
}

/** Helm releases with their values, one per scale set. */
export function arcScaleSets(pool, group, drained = false, options = {}) {
  return scaleSets(pool, options).map((set) => ({
    release: set.release,
    name: set.name,
    values: arcValues(pool, group, drained, set),
  }));
}

function arcJobPolicies(pool, options) {
  return scaleSets(pool, options).map((set) => {
    const { priorityClassName, schedulerName, nodeSelector } = runnerPlacement(
      pool,
      set
    );
    return {
      name: jobPolicyName(set),
      template: {
        metadata: { labels: { 'hive-runners.net/workload': 'job' } },
        spec: {
          priorityClassName,
          schedulerName,
          nodeSelector,
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          securityContext: seccomp,
          containers: [
            {
              name: '$job',
              resources: runnerResources(set, false),
              securityContext: {
                allowPrivilegeEscalation: false,
                capabilities: { drop: ['NET_RAW'] },
              },
            },
          ],
        },
      },
    };
  });
}

function runnerVariables(pool, { group, drained, machine, nodes, minimum }) {
  const gitlab = pool.platform === 'gitlab';
  const placement = { machine, nodes };
  const profile = pool.profile ?? 'minikube';
  const kubeconfig =
    profile === 'minikube' || profile === 'k3s'
      ? '/home/hive-runner/.kube/config'
      : `/home/hive-runner/kube-${profile}`;
  return {
    ...(gitlab
      ? {
          hive_gitlab_version: pool.gitlabChartVersion,
          hive_gitlab_values: gitlabValues(pool, drained),
          hive_gitlab_releases: gitlabReleases(pool, drained, placement),
          hive_priority_classes: priorityClasses(pool),
        }
      : {
          hive_arc_version: pool.arcVersion,
          hive_arc_scale_sets: arcScaleSets(pool, group, drained, placement),
          hive_priority_classes: priorityClasses(pool),
          ...(pool.containerMode === 'kubernetes-novolume'
            ? { hive_arc_job_policies: arcJobPolicies(pool, placement) }
            : {}),
        }),
    hive_platform: gitlab ? 'gitlab' : 'github',
    ...(gitlab
      ? {
          hive_gitlab_egress: pool.gitlabEgressIPv4,
          hive_gitlab_port: Number(new URL(pool.gitlabUrl).port || 443),
        }
      : {}),
    hive_profile: profile,
    hive_cluster: profile === 'k3s' ? 'k3s' : 'minikube',
    hive_nodes: Math.max(1, nodes.length),
    ...(pool.containerMode === 'hostDocker'
      ? { hive_docker_gid: pool.dockerGid, hive_work_root: hostWorkRoot }
      : {}),
    hive_kubeconfig: kubeconfig,
    hive_gpu_count: machineResources(pool).gpus,
    hive_minimum: minimum,
    hive_disk_mib: pool.diskMiB,
    hive_minikube_cpus: pool.cpus,
    hive_minikube_memory: pool.memoryMiB,
    hive_container_mode: pool.containerMode ?? 'process',
  };
}

export function runnerHost({
  run = runProcess,
  env = process.env,
  fetcher,
} = {}) {
  async function prepareGithub(pool, group) {
    const { client, credentials } = await githubRunnerAuth(pool, {
      env,
      run,
      fetcher,
    });
    if (group) {
      await client.ensureGroup(pool.scope, group, pool.selectedRepositories);
    } else {
      await client.requirePrivateRepo(pool.scope);
    }
    return credentials;
  }

  return async (
    pool,
    {
      ip,
      group,
      user = 'root',
      knownHosts,
      machine,
      nodes = [],
      minimum = sizing([pool]).minimum,
    },
    operation = 'deploy'
  ) => {
    requireValue(
      isIP(ip) || /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(ip),
      'Invalid SSH host'
    );
    match(user, /^[a-z_][a-z0-9_-]{0,31}$/, 'SSH user');
    requireValue(
      ['deploy', 'deploy-drained', 'drain', 'inspect', 'park'].includes(
        operation
      ),
      'Invalid runner operation'
    );
    const gitlab = pool.platform === 'gitlab';
    requireValue(
      gitlab || projectPool(pool) || group,
      'Organization deployments require a distinct runner group'
    );
    const deploying = operation.startsWith('deploy');
    const credentials = !deploying
      ? {}
      : gitlab
        ? await gitlabAuthentication(
            pool,
            { env, fetcher },
            { ip, machine, nodes }
          )
        : await prepareGithub(pool, group);
    const drained = operation === 'deploy-drained';
    const inventory = {
      all: {
        hosts: {
          runner: { ansible_host: ip, ansible_user: user },
        },
      },
    };
    const output = await runPlaybook({
      run,
      env,
      path: gitlab ? gitlabPlaybook : playbook,
      tags: deploying ? 'deploy' : operation,
      inventory,
      knownHosts,
      variables: runnerVariables(pool, {
        group,
        drained,
        machine,
        nodes,
        minimum,
      }),
      secrets: { HIVE_RUNNER_AUTH_JSON: JSON.stringify(credentials) },
    });
    return operation === 'inspect' || operation === 'drain'
      ? runnerStatus(output)
      : null;
  };
}

function runnerStatus(output) {
  const status = output.match(
    /"HIVE_RUNNER_COUNT=([0-9]+);([0-9]+);([0-9.]+);([0-9]+)"/
  );
  requireValue(status, 'Runner count missing from Ansible output');
  return {
    runners: Number(status[1]),
    availableMemoryMiB: Number(status[2]),
    load1: Number(status[3]),
    availableDiskMiB: Number(status[4]),
  };
}

export const arcHost = runnerHost;

async function gitlabAuthentication(pool, options, { ip, machine, nodes }) {
  if (!pool.classes && !pool.hostLabel && pool.containerMode !== 'hostDocker') {
    return gitlabRunnerAuth(pool, options, { ip });
  }
  const releases = gitlabReleases(pool, false, { machine, nodes });
  return Object.fromEntries(
    await Promise.all(
      gitlabPools(pool, { machine, nodes }).map(async (entry, index) => [
        releases[index].name,
        await gitlabRunnerAuth(entry, options, { ip }),
      ])
    )
  );
}
