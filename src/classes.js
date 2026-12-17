import { gitlabBindings } from './gitlab-bindings.js';
import { labelList, labelSettings } from './labels.js';
import { jobOverhead } from './resources.js';
import { integer, requireValue } from './validation.js';

/**
 * Resources each node keeps for the kubelet, container runtime, ARC and
 * system daemons. They match the reserve the equal-split mode subtracts.
 */
export const nodeReserve = Object.freeze({
  cpuMillis: 1200,
  memoryMiB: 1280,
  diskMiB: 4608,
});

export const packingModes = ['spread', 'mostAllocated'];
export const mostAllocatedScheduler = 'hive-most-allocated';

const className = /^[a-z][a-z0-9-]{0,14}$/;
const keys = ['cpuMillis', 'memoryMiB', 'diskMiB'];

function requestOf(input, label) {
  return {
    cpuMillis: integer(input.cpuMillis, 100, 64000, `${label} cpuMillis`),
    memoryMiB: integer(input.memoryMiB, 256, 1048576, `${label} memoryMiB`),
    diskMiB: integer(input.diskMiB ?? 512, 512, 4194304, `${label} diskMiB`),
    gpus: 0,
  };
}

/**
 * Jobs of one class that fit on one node: the scarcest resource after the
 * node reserve, divided by the class request plus the per-job overhead.
 */
export function perNode(node, request, overhead) {
  return Math.min(
    ...keys.map((key) =>
      Math.max(
        0,
        Math.floor(
          (node[key] - nodeReserve[key]) / (request[key] + overhead[key])
        )
      )
    )
  );
}

/** `max auto`: the sum over all nodes of the jobs one node can host. */
export function autoMax(nodes, request, overhead) {
  return nodes.reduce(
    (total, node) => total + perNode(node, request, overhead),
    0
  );
}

function classMax(value, computed, label) {
  if (value === undefined || value === 'auto') {
    return computed;
  }
  return integer(value, 1, computed, `${label} max (auto is ${computed})`);
}

function oneClass(input, name, context) {
  const { pool, nodes, overhead, inheritedLabels, platform } = context;
  const label = `Class ${name} of pool ${pool}`;
  requireValue(className.test(name), `Invalid runner class name ${name}`);
  requireValue(
    input && typeof input === 'object' && !Array.isArray(input),
    `${label} must be an object`
  );
  const request = requestOf(input, label);
  const computed = autoMax(nodes, request, overhead);
  requireValue(
    computed > 0,
    `${label} fits on no node: it needs ${request.cpuMillis}m CPU, ${request.memoryMiB} MiB memory and ${request.diskMiB} MiB disk plus overhead, and each node offers ${nodes
      .map((node) => keys.map((key) => node[key] - nodeReserve[key]).join('/'))
      .join(', ')} (cpuMillis/memoryMiB/diskMiB after the reserve)`
  );
  const max = classMax(input.max, computed, label);
  const min = integer(
    input.min ?? 0,
    0,
    Number.MAX_SAFE_INTEGER,
    `${label} min`
  );
  requireValue(
    min <= max,
    `${label} has min ${min} above its max ${max}${input.max === undefined || input.max === 'auto' ? ' (computed from node allocatable)' : ''}`
  );
  const cpuLimit =
    input.cpuLimit === undefined
      ? undefined
      : integer(input.cpuLimit, request.cpuMillis, 256000, `${label} cpuLimit`);
  const scaleSet = `${pool}-${name}`;
  return {
    cpuMillis: request.cpuMillis,
    memoryMiB: request.memoryMiB,
    diskMiB: request.diskMiB,
    ...(cpuLimit === undefined ? {} : { cpuLimit }),
    min,
    max,
    autoMax: computed,
    ...(input.priority === undefined
      ? {}
      : {
          priority: integer(input.priority, 0, 1000000000, `${label} priority`),
        }),
    scaleSet,
    priorityClassName: `hive-${scaleSet}`,
    ...labelSettings(
      {
        platform,
        labels: [
          ...inheritedLabels,
          ...labelList(input.labels, 'class labels', {
            caseSensitive: platform === 'gitlab',
          }),
        ],
        hostLabel: input.hostLabel,
      },
      scaleSet
    ),
  };
}

/**
 * Parse `(classes ...)` and `(packing ...)` of a fleet pool. Every class gets
 * its own ARC scale set `<pool>-<class>`, a non-preempting PriorityClass and
 * a `max` derived from the node allocatable resources.
 */
export function classSettings(
  input,
  { pool, platform, containerMode, nodes, labels }
) {
  const packing = input.packing ?? 'spread';
  requireValue(
    packingModes.includes(packing),
    `Packing must be one of ${packingModes.join(', ')}`
  );
  if (input.classes === undefined) {
    requireValue(
      packing === 'spread',
      'Packing applies to runner classes; declare classes for the pool'
    );
    return {};
  }
  requireValue(
    input.classes &&
      typeof input.classes === 'object' &&
      !Array.isArray(input.classes) &&
      Object.keys(input.classes).length > 0,
    'classes must name at least one runner class'
  );
  const overhead = jobOverhead(containerMode, platform);
  const context = {
    pool,
    nodes,
    overhead,
    inheritedLabels: labels.slice(1),
    platform,
  };
  const classes = Object.fromEntries(
    Object.entries(input.classes).map(([name, value]) => [
      name,
      {
        ...oneClass(value, name, context),
        ...(platform === 'gitlab'
          ? {
              ...gitlabBindings(value.gitlabRunners),
              gitlabRunnerId: value.gitlabRunners
                ? undefined
                : integer(
                    value.gitlabRunnerId,
                    1,
                    Number.MAX_SAFE_INTEGER,
                    'GitLab class runner ID'
                  ),
              credentialsEnv: value.gitlabRunners
                ? undefined
                : gitlabTokenVariable(value.credentialsEnv),
            }
          : {}),
      },
    ])
  );
  return { classes, packing };
}

/** The classes of a pool with their names and Kubernetes job requests. */
export function runnerClasses(pool) {
  return Object.entries(pool.classes ?? {}).map(([name, runnerClass]) => ({
    ...runnerClass,
    name,
    job: {
      cpuMillis: runnerClass.cpuMillis,
      memoryMiB: runnerClass.memoryMiB,
      diskMiB: runnerClass.diskMiB,
      gpus: 0,
    },
  }));
}

/** Non-preempting priority classes, applied before the scale sets. */
export function priorityClasses(pool) {
  return runnerClasses(pool).map((runnerClass) => ({
    apiVersion: 'scheduling.k8s.io/v1',
    kind: 'PriorityClass',
    metadata: {
      name: runnerClass.priorityClassName,
      labels: { 'hive-runners.net/pool': pool.label },
    },
    value: runnerClass.priority ?? 0,
    preemptionPolicy: 'Never',
    globalDefault: false,
    description: `Hive Runners class ${runnerClass.name} of pool ${pool.label}; never evicts running jobs`,
  }));
}

/**
 * A kube-scheduler profile that scores nodes by MostAllocated so jobs pack
 * onto as few nodes as possible. The default profile stays unchanged.
 */
export function schedulerConfiguration() {
  return {
    apiVersion: 'kubescheduler.config.k8s.io/v1',
    kind: 'KubeSchedulerConfiguration',
    clientConnection: {
      kubeconfig: '/var/lib/rancher/k3s/server/cred/scheduler.kubeconfig',
    },
    profiles: [
      { schedulerName: 'default-scheduler' },
      {
        schedulerName: mostAllocatedScheduler,
        pluginConfig: [
          {
            name: 'NodeResourcesFit',
            args: {
              scoringStrategy: {
                type: 'MostAllocated',
                resources: [
                  { name: 'cpu', weight: 1 },
                  { name: 'memory', weight: 1 },
                ],
              },
            },
          },
        ],
      },
    ],
  };
}

function gitlabTokenVariable(value) {
  requireValue(
    typeof value === 'string' && /^[A-Z_][A-Z0-9_]*$/.test(value),
    'Invalid GitLab class token variable'
  );
  return value;
}
