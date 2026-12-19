import { createHash, X509Certificate } from 'node:crypto';
import { URL } from 'node:url';
import {
  gitlabScope,
  httpsOrigin,
  integer,
  match,
  poolRepositories,
  projectPool,
  requireValue,
  secret,
} from './config.js';
import { HttpError, httpClient } from './http.js';
import { sameLabels } from './labels.js';
import { k8sResources } from './resources.js';
import { runnerClasses, mostAllocatedScheduler } from './classes.js';

export function gitlabClient(origin, token, fetcher, signal) {
  const request = httpClient(httpsOrigin(origin, 'GitLab server'), {
    fetcher,
    signal,
  });
  const api = (path, options = {}) =>
    request(`/api/v4${path}`, {
      ...options,
      extraHeaders: { 'private-token': token },
    });
  const id = (value) => integer(value, 1, Number.MAX_SAFE_INTEGER, 'GitLab ID');
  const path = (scope) =>
    encodeURIComponent(match(scope, gitlabScope, 'GitLab scope'));
  const scopePath = (scope, type) =>
    `/${match(type, /^(project|group)$/, 'GitLab scope type')}s/${path(scope)}`;
  async function privateScope(scope, type) {
    const result = await api(scopePath(scope, type));
    requireValue(
      result?.visibility === 'private',
      'GitLab scope must be private'
    );
    return result;
  }
  async function list(endpoint, query = '') {
    const records = [];
    for (let page = 1; page <= 100; page++) {
      const entries = await api(
        `${endpoint}?per_page=100&page=${page}${query}`
      );
      requireValue(Array.isArray(entries), 'Unexpected GitLab list response');
      records.push(...entries);
      if (entries.length < 100) {
        return records;
      }
    }
    throw new Error('GitLab pagination limit reached');
  }
  const runnerPolicy = (labels) => {
    const tags = [labels]
      .flat()
      .map((label) =>
        match(label, /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, 'runner tag')
      );
    requireValue(
      tags.length > 0 &&
        tags.length <= 50 &&
        new Set(tags).size === tags.length,
      'Use 1 to 50 distinct GitLab tags'
    );
    return { tag_list: tags, run_untagged: false };
  };
  return {
    privateScope,
    async rateLimit() {
      let headers;
      await api('/user', {
        onHeaders: (value) => {
          headers = value;
        },
      });
      const limit = headers.get('RateLimit-Limit');
      const remaining = headers.get('RateLimit-Remaining');
      requireValue(
        /^[0-9]+$/.test(limit) && /^[0-9]+$/.test(remaining),
        'Missing GitLab API rate limit headers'
      );
      const total = integer(
        Number(limit),
        1,
        Number.MAX_SAFE_INTEGER,
        'GitLab API limit'
      );
      return {
        total,
        used:
          total - integer(Number(remaining), 0, total, 'GitLab API remaining'),
      };
    },
    pipeline: (scope, pipelineId) =>
      api(`/projects/${path(scope)}/pipelines/${id(pipelineId)}`),
    listPipelines: (scope, ref) =>
      list(
        `/projects/${path(scope)}/pipelines`,
        `&ref=${encodeURIComponent(ref)}&order_by=id&sort=desc`
      ),
    pipelineJobs: (scope, pipelineId) =>
      list(
        `/projects/${path(scope)}/pipelines/${id(pipelineId)}/jobs`,
        '&include_retried=true'
      ),
    retryJob: (scope, jobId) =>
      api(`/projects/${path(scope)}/jobs/${id(jobId)}/retry`, {
        method: 'POST',
      }),

    listRunners: (scope, type = 'project') =>
      list(`${scopePath(scope, type)}/runners`),
    pendingJobs: (scope) =>
      list(`${scopePath(scope, 'project')}/jobs`, '&scope%5B%5D=pending'),
    deleteRunner: (runnerId) =>
      api(`/runners/${id(runnerId)}`, { method: 'DELETE' }),
    runner: (runnerId) => api(`/runners/${id(runnerId)}`),
    job: (scope, jobId) => api(`/projects/${path(scope)}/jobs/${id(jobId)}`),
    listProjects: (scope) =>
      list(
        `/groups/${path(scope)}/projects`,
        '&include_subgroups=true&with_shared=false'
      ),
    async verify(auth, instance) {
      const body = {
        token: auth,
        system_id: `r_${createHash('sha256').update(`hive-preflight/${instance}`).digest('hex').slice(0, 12)}`,
      };
      const runner = await request('/api/v4/runners/verify', {
        method: 'POST',
        body,
      });
      // GitLab records a heartbeat from the verification ID. Remove only that synthetic manager.
      try {
        await request('/api/v4/runners/managers', { method: 'DELETE', body });
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) {
          throw error;
        }
      }
      return runner;
    },
    async createRunner(
      scope,
      type,
      label,
      name = `Hive Runners ${[label].flat()[0]}`
    ) {
      const target = await privateScope(scope, type);
      return api('/user/runners', {
        method: 'POST',
        body: {
          runner_type: `${type}_type`,
          [`${type}_id`]: id(target.id),
          description: name,
          ...(type === 'project' ? { locked: true } : {}),
          ...runnerPolicy(label),
        },
      });
    },
    configureRunner: (runnerId, label) =>
      api(`/runners/${id(runnerId)}`, {
        method: 'PUT',
        body: runnerPolicy(label),
      }),
  };
}

async function validateRunnerScope(client, pool, scope, runner) {
  if (projectPool(pool)) {
    requireValue(
      runner.locked === true &&
        runner.projects?.length === 1 &&
        runner.projects[0].id === scope.id,
      'GitLab runner must be locked to the private project'
    );
  } else {
    requireValue(
      runner.groups?.length === 1 && runner.groups[0].id === scope.id,
      'GitLab runner must belong to the private group'
    );
    const expected = new Set(poolRepositories(pool));
    const projects = await client.listProjects(pool.scope);
    requireValue(
      projects.length === expected.size &&
        projects.every(
          (project) =>
            project.visibility === 'private' &&
            expected.has(project.path_with_namespace)
        ),
      'GitLab group projects must match selectedRepositories and be private'
    );
  }
}

function gitlabCertificate(pool, env) {
  if (!pool.gitlabCAEnv) {
    return {};
  }
  const certificate = secret(pool.gitlabCAEnv, env);
  const certificates = certificate.match(
    /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g
  );
  requireValue(certificates?.length, 'Expected PEM certificates for GitLab');
  for (const pem of certificates) {
    new X509Certificate(pem);
  }
  return {
    [`${new URL(pool.gitlabUrl).hostname}.crt`]: certificates.join('\n'),
  };
}

export async function gitlabRunnerAuth(pool, { env, fetcher }, target) {
  const credentials = match(
    secret(pool.credentialsEnv, env),
    /^glrt-[A-Za-z0-9_.-]+$/,
    'GitLab runner authentication token'
  );
  const client = gitlabClient(
    pool.gitlabUrl,
    secret(pool.groupTokenEnv, env),
    fetcher
  );
  const scope = await client.privateScope(pool.scope, pool.gitlabScopeType);
  const runner = await client.runner(pool.gitlabRunnerId);
  const verified = await client.verify(
    credentials,
    `${pool.gitlabUrl}/${target.ip}/${pool.profile}`
  );
  requireValue(
    verified?.id === pool.gitlabRunnerId &&
      runner.runner_type === `${pool.gitlabScopeType}_type` &&
      runner.run_untagged === false &&
      runner.paused === false &&
      sameLabels(runner.tag_list, pool.labels ?? [pool.label], {
        caseSensitive: true,
      }),
    'GitLab runner must be enabled, scoped to the pool, and accept only its configured tag'
  );
  await validateRunnerScope(client, pool, scope, runner);
  return {
    'runner-token': credentials,
    ...gitlabCertificate(pool, env),
  };
}

// On scale-down preStop runs while the manager is still present. The inspector
// counts terminating manager pods as well as unfinished jobs before retirement.
const gracefulStop = `pid=$(pgrep -xo gitlab-runner) || exit 0
kill -QUIT "$pid" || exit 0
while kill -0 "$pid" 2>/dev/null; do sleep 1; done`;

export function gitlabValues(pool, drained = false) {
  // Fleet process scripts run directly in dedicated native Kubernetes job pods;
  // persistent process runners use the host shell executor instead.
  const { job } = pool;
  const limits = k8sResources(job).limits;
  if (pool.cpuLimit) {
    limits.cpu = `${pool.cpuLimit}m`;
  }
  const privileged = pool.containerMode === 'dind';
  const hostDocker = pool.containerMode === 'hostDocker';
  const podPatch = [
    { op: 'add', path: '/automountServiceAccountToken', value: false },
    { op: 'add', path: '/enableServiceLinks', value: false },
  ];
  return {
    gitlabUrl: pool.gitlabUrl,
    ...(pool.gitlabCAEnv ? { certsSecretName: 'hive-gitlab-ca' } : {}),
    replicas: drained || pool.capacity === 0 ? 0 : 1,
    deploymentLabels: { 'hive-runners.net/workload': 'manager' },
    ...(hostDocker
      ? {
          ...(pool.node
            ? { nodeSelector: { 'kubernetes.io/hostname': pool.node } }
            : {}),
          podSecurityContext: {
            runAsUser: 100,
            fsGroup: 65533,
            supplementalGroups: [pool.dockerGid],
          },
          volumes: [
            {
              name: 'docker-socket',
              hostPath: { path: '/var/run/docker.sock', type: 'Socket' },
            },
          ],
          volumeMounts: [
            { name: 'docker-socket', mountPath: '/var/run/docker.sock' },
          ],
        }
      : {}),
    concurrent: Math.max(1, pool.capacity),
    fullnameOverride: 'hive-gitlab',
    terminationGracePeriodSeconds: 86400,
    strategy: { type: 'Recreate' },
    unregisterRunners: false,
    deploymentLifecycle: {
      preStop: { exec: { command: ['/bin/sh', '-c', gracefulStop] } },
    },
    podLabels: { 'hive-runners.net/workload': 'manager' },
    resources: k8sResources({
      cpuMillis: 150,
      memoryMiB: 256,
      diskMiB: 512,
      gpus: 0,
    }),
    rbac: {
      create: true,
      rules: [
        {
          resources: ['pods'],
          verbs: ['create', 'delete', 'get', 'list', 'watch'],
        },
        {
          resources: ['pods/attach', 'pods/exec'],
          verbs: ['create', 'delete', 'get', 'patch'],
        },
        { resources: ['pods/log'], verbs: ['get', 'list'] },
        {
          resources: ['secrets'],
          verbs: ['create', 'delete', 'get', 'update'],
        },
        { resources: ['serviceaccounts'], verbs: ['get'] },
        { resources: ['services'], verbs: ['create', 'get'] },
      ],
    },
    runners: {
      secret: 'hive-gitlab-auth',
      config:
        [
          '[[runners]]',
          `  executor = "${hostDocker ? 'docker' : 'kubernetes'}"`,
          `  limit = ${pool.capacity}`,
          `  request_concurrency = ${Math.max(1, Math.min(10, pool.capacity))}`,
          '  [runners.feature_flags]',
          '    FF_USE_ADVANCED_POD_SPEC_CONFIGURATION = true',
          ...(hostDocker ? ['    FF_NETWORK_PER_BUILD = true'] : []),
          '  [runners.kubernetes]',
          '    namespace = "hive-runners"',
          ...(pool.priorityClassName
            ? [`    priority_class_name = "${pool.priorityClassName}"`]
            : []),
          ...(pool.packing === 'mostAllocated'
            ? [`    scheduler_name = "${mostAllocatedScheduler}"`]
            : []),
          `    image = ${JSON.stringify(pool.runnerImage)}`,
          `    privileged = ${privileged}`,
          `    allow_privilege_escalation = ${privileged}`,
          ...Object.entries({
            cpu: limits.cpu,
            memory: limits.memory,
            ephemeral_storage: limits['ephemeral-storage'],
          }).flatMap(([key, value]) => [
            `    ${key}_request = "${key === 'cpu' ? `${job.cpuMillis}m` : value}"`,
            `    ${key}_limit = "${value}"`,
          ]),
          ...(pool.node
            ? [
                '    [runners.kubernetes.node_selector]',
                `      "kubernetes.io/hostname" = ${JSON.stringify(pool.node)}`,
              ]
            : []),
          '    [runners.kubernetes.pod_labels]',
          '      "hive-runners.net/workload" = "job"',
          `      "hive-runners.net/scale-set" = ${JSON.stringify(pool.label)}`,
          '    [[runners.kubernetes.pod_spec]]',
          '      name = "tokenless"',
          '      patch_type = "json"',
          `      patch = '${JSON.stringify(podPatch)}'`,
          ...spreadConfig(pool),
          ...(job.gpus
            ? [
                '    [[runners.kubernetes.pod_spec]]',
                '      name = "gpu"',
                '      patch_type = "strategic"',
                `      patch = '${JSON.stringify(gpuJobPatch(job))}'`,
              ]
            : []),
          '',
        ].join('\n') + (hostDocker ? dockerConfig(pool) : ''),
    },
  };
}

/** Each class has a separate GitLab identity, so tags select its resource limits. */
export function gitlabPools(pool, { machine, nodes = [] } = {}) {
  const entries = pool.classes
    ? runnerClasses(pool).map((entry) => ({
        ...pool,
        classes: undefined,
        label: entry.scaleSet,
        priority: entry.priority,
        labels: entry.labels,
        hostLabel: entry.hostLabel,
        job: entry.job,
        capacity: entry.max,
        gitlabRunnerId: entry.gitlabRunnerId,
        credentialsEnv: entry.credentialsEnv,
        gitlabRunners: entry.gitlabRunners,
        priorityClassName: entry.priorityClassName,
        cpuLimit: entry.cpuLimit,
      }))
    : [pool];
  return entries.flatMap((entry) => {
    if (
      !entry.hostLabel &&
      pool.containerMode === 'hostDocker' &&
      pool.profile === 'k3s'
    ) {
      const hosts = nodes.length ? nodes : pool.gitlabNodes;
      requireValue(hosts?.length > 0, 'GitLab host Docker needs cluster nodes');
      return hosts.map((host, index) => ({
        ...entry,
        node: host,
        releaseName: releaseName(entry.label, host),
        capacity:
          Math.floor(entry.capacity / hosts.length) +
          Number(index < entry.capacity % hosts.length),
      }));
    }
    if (!entry.hostLabel) {
      return [entry];
    }
    const hosts = nodes.length
      ? nodes
      : machine
        ? [machine]
        : (pool.gitlabNodes ?? Object.keys(entry.gitlabRunners ?? {}));
    requireValue(
      hosts.length > 0,
      'GitLab hostLabel needs gitlabRunners identities'
    );
    return hosts.map((host, index) => {
      const binding = entry.gitlabRunners?.[host];
      requireValue(binding, `Missing GitLab runner identity for host ${host}`);
      return {
        ...entry,
        ...binding,
        host,
        node: pool.profile === 'k3s' ? host : undefined,
        releaseName: releaseName(entry.label, host),
        labels: [...entry.labels, host],
        capacity:
          Math.floor(entry.capacity / hosts.length) +
          Number(index < entry.capacity % hosts.length),
      };
    });
  });
}

export function gitlabReleases(pool, drained = false, options = {}) {
  return gitlabPools(pool, options)
    .map((entry) => ({
      name:
        entry.releaseName ??
        (pool.classes ? `hive-${entry.label}` : 'hive-gitlab'),
      values: gitlabValues(entry, drained),
    }))
    .map((entry) => ({
      ...entry,
      values: {
        ...entry.values,
        fullnameOverride: entry.name,
        runners: { ...entry.values.runners, secret: `${entry.name}-auth` },
      },
    }));
}

function gpuJobPatch(job) {
  return {
    containers: [
      {
        name: 'build',
        resources: {
          requests: { 'nvidia.com/gpu': String(job.gpus) },
          limits: { 'nvidia.com/gpu': String(job.gpus) },
        },
      },
    ],
  };
}

function releaseName(label, host) {
  const name = `hive-${label}-${host}`;
  return name.length <= 53
    ? name
    : `${name.slice(0, 40)}-${createHash('sha256').update(name).digest('hex').slice(0, 12)}`;
}

function spreadConfig(pool) {
  if (pool.profile !== 'k3s' || pool.packing === 'mostAllocated' || pool.node) {
    return [];
  }
  const patch = {
    topologySpreadConstraints: [
      {
        maxSkew: 1,
        topologyKey: 'kubernetes.io/hostname',
        whenUnsatisfiable: 'ScheduleAnyway',
        labelSelector: {
          matchLabels: { 'hive-runners.net/scale-set': pool.label },
        },
      },
    ],
  };
  return [
    '    [[runners.kubernetes.pod_spec]]',
    '      name = "spread"',
    '      patch_type = "strategic"',
    `      patch = '${JSON.stringify(patch)}'`,
  ];
}

function dockerConfig(pool) {
  const { job } = pool;
  return [
    '  [runners.docker]',
    `    image = ${JSON.stringify(pool.runnerImage)}`,
    '    privileged = false',
    '    disable_cache = true',
    `    cpus = "${job.cpuMillis / 1000}"`,
    `    memory = "${job.memoryMiB}m"`,
    `    service_cpus = "0.1"`,
    '    service_memory = "128m"',
    '    volumes = []',
    ...(pool.cgroupParent
      ? [
          `    cgroup_parent = ${JSON.stringify(pool.cgroupParent)}`,
          `    service_cgroup_parent = ${JSON.stringify(pool.cgroupParent)}`,
        ]
      : []),
    '    [runners.docker.container_labels]',
    `      "hive-runners.net/gitlab-origin" = ${JSON.stringify(pool.gitlabUrl)}`,
    `      "hive-runners.net/gitlab-runner" = "${pool.gitlabRunnerId}"`,
    '',
  ].join('\n');
}
