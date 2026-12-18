import { readFile as readText, statfs as fsStat } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { isAbsolute } from 'node:path';
import { integer, match, object, requireValue } from '../config.js';
import { labelList } from '../labels.js';
import { parseNotation, fromCompact } from '../notation.js';
import { sliceName, slicePath } from '../slices.js';

/** Strategies and defaults follow hive-mind's queue configuration. */
export const strategies = Object.freeze([
  'reject',
  'enqueue',
  'dequeue-one-at-a-time',
]);
/** 61.8% in basis points; usage at the threshold counts as throttled. */
export const defaultThreshold = 6180;
export const pooledResources = Object.freeze([
  'ram',
  'cpu',
  'disk',
  'githubApi',
  'gitlabApi',
]);
const environmentNames = {
  ram: 'RAM',
  cpu: 'CPU',
  disk: 'DISK',
  githubApi: 'GITHUB_API',
  gitlabApi: 'GITLAB_API',
};
const defaults = {
  ram: { threshold: defaultThreshold, strategy: 'enqueue' },
  cpu: { threshold: defaultThreshold, strategy: 'enqueue' },
  disk: { threshold: defaultThreshold, strategy: 'enqueue' },
  gitlabApi: { threshold: 7500, strategy: 'dequeue-one-at-a-time' },
  githubApi: { threshold: 7500, strategy: 'dequeue-one-at-a-time' },
};
const percent = /^([0-9]{1,3})(?:\.([0-9]{1,2}))?%$/;
const mebibyte = 1048576;

/** Parse `61.8%` or a 0–1 ratio such as `0.618` into exact basis points. */
export function basisPoints(value, label) {
  if (typeof value === 'number') {
    requireValue(
      Number.isFinite(value) && value > 0 && value <= 1,
      `Invalid ${label}`
    );
    return integer(Math.round(value * 10000), 1, 10000, label);
  }
  const parts = typeof value === 'string' && value.match(percent);
  requireValue(parts, `Invalid ${label}`);
  const points =
    Number(parts[1]) * 100 + Number((parts[2] ?? '').padEnd(2, '0'));
  return integer(points, 1, 10000, label);
}

export function duration(value, label) {
  if (typeof value === 'number') {
    return integer(value, 0, 86400000, label);
  }
  const parts = typeof value === 'string' && value.match(/^([0-9]+)(ms|s|m)$/);
  requireValue(parts, `Invalid ${label}`);
  const scale = { ms: 1, s: 1000, m: 60000 }[parts[2]];
  return integer(Number(parts[1]) * scale, 0, 86400000, label);
}

function commandSource(resource, args) {
  requireValue(
    typeof args[0] === 'string' &&
      isAbsolute(args[0]) &&
      args.every((part) => typeof part === 'string' && !part.includes('\0')),
    `Use an absolute ${resource} admission probe`
  );
  return { kind: 'command', argv: args };
}

function sourceOf(resource, rule) {
  const raw = [rule.source ?? []].flat();
  const [kind, ...args] = raw;
  if (kind === 'command') {
    return commandSource(resource, args);
  }
  if (resource === 'disk') {
    const path = rule.path ?? '/';
    requireValue(
      typeof path === 'string' && isAbsolute(path),
      'Use an absolute disk admission path'
    );
    requireValue(
      kind === undefined || kind === 'statfs',
      `Unsupported disk admission source ${kind}`
    );
    return { kind: 'statfs', path };
  }
  if (['githubApi', 'gitlabApi'].includes(resource)) {
    const platform = resource.slice(0, -3);
    requireValue(
      kind === undefined || kind === platform,
      `Unsupported ${resource} admission source ${kind}`
    );
    return { kind: platform };
  }
  const builtin = kind ?? (resource === 'ram' ? 'meminfo' : 'load5');
  if (builtin === 'cgroup' && resource === 'ram') {
    return {
      kind: builtin,
      slice: match(args[0], sliceName, 'admission slice'),
    };
  }
  requireValue(
    resource === 'ram'
      ? builtin === 'meminfo'
      : resource === 'cpu' && ['load1', 'load5', 'load15'].includes(builtin),
    `Unsupported ${resource} admission source ${builtin}`
  );
  return { kind: builtin };
}

/** A rule is `(61.8% enqueue)`, `{61.8%: enqueue, source: ...}` or explicit fields. */
function ruleOf(resource, value, env, budgetSlice) {
  const prefix = `HIVE_ADMISSION_${environmentNames[resource] ?? resource.toUpperCase().replaceAll('-', '_')}`;
  const builtin = defaults[resource] ?? defaults.ram;
  const rule = Array.isArray(value)
    ? { [value[0]]: value[1] }
    : typeof value === 'string'
      ? { [value]: undefined }
      : object(value ?? {}, `${resource} admission`);
  const settings = ruleSettings(rule, resource, builtin, env, prefix);
  return {
    resource,
    ...settings,
    source: configuredRuleSource(rule, resource, env, prefix, budgetSlice),
    ...(rule.claim === undefined
      ? {}
      : {
          claim: integer(
            rule.claim,
            0,
            Number.MAX_SAFE_INTEGER,
            `${resource} claim`
          ),
        }),
  };
}

function ruleSettings(rule, resource, builtin, env, prefix) {
  const key = Object.keys(rule).find((name) => percent.test(name));
  const threshold =
    rule.threshold ??
    key ??
    env[`${prefix}_THRESHOLD`] ??
    builtin.threshold / 10000;
  const strategy =
    rule.strategy ??
    (key && rule[key]) ??
    env[`${prefix}_STRATEGY`] ??
    builtin.strategy;
  requireValue(
    strategies.includes(strategy),
    `Unsupported ${resource} admission strategy ${strategy}`
  );
  return {
    threshold: basisPoints(
      typeof threshold === 'string' && !threshold.endsWith('%')
        ? Number(threshold)
        : threshold,
      `${resource} admission threshold`
    ),
    strategy,
  };
}

function configuredRuleSource(rule, resource, env, prefix, budgetSlice) {
  const configuredSource = env[`${prefix}_SOURCE`];
  const source =
    rule.source ??
    (configuredSource?.startsWith('[')
      ? JSON.parse(configuredSource)
      : configuredSource) ??
    (budgetSlice && resource === 'ram' ? ['cgroup', budgetSlice] : undefined);
  return sourceOf(resource, {
    source,
    path: rule.path ?? env[`${prefix}_PATH`],
  });
}

function weightsOf(value) {
  const weights = object(value ?? {}, 'admission weights');
  const pairs = weights.label === undefined ? [] : [weights.label];
  const entries = (Array.isArray(pairs[0]?.[0]) ? pairs[0] : pairs).map(
    (pair) => {
      requireValue(
        Array.isArray(pair) && pair.length === 2,
        'Use (label NAME WEIGHT) admission weights'
      );
      return [
        labelList(pair[0], 'weight label')[0],
        integer(pair[1], 1, 64, 'admission weight'),
      ];
    }
  );
  return {
    default: integer(weights.default ?? 1, 1, 64, 'default admission weight'),
    tags: Object.fromEntries(entries),
    labels: Object.fromEntries(
      entries.map(([name, value]) => [name.toLowerCase(), value])
    ),
  };
}

function admissionBlock(input, env) {
  const fromEnv =
    input === undefined && env.HIVE_ADMISSION_CONFIG
      ? fromCompact(parseNotation(env.HIVE_ADMISSION_CONFIG))
      : undefined;
  return object(fromEnv?.admission ?? fromEnv ?? input ?? {}, 'admission');
}

/**
 * Normalise the `admission` block. Links Notation fields win over
 * `HIVE_ADMISSION_*` environment variables, which win over the defaults.
 * `HIVE_ADMISSION_CONFIG` holds the whole block when the file has none.
 */
export function admissionConfig(
  input,
  env = process.env,
  { github, budgetSlice } = {}
) {
  const block = admissionBlock(input, env);
  const mode = block.mode ?? env.HIVE_ADMISSION_MODE ?? 'fixedShare';
  requireValue(
    ['fixedShare', 'pooled'].includes(mode),
    `Unsupported admission mode ${mode}`
  );
  if (mode === 'fixedShare') {
    return { mode };
  }
  const custom = Object.entries(
    object(block.resources ?? {}, 'admission resources')
  );
  for (const [resource] of custom) {
    match(resource, /^[a-z][a-z0-9-]{0,30}$/, 'custom admission resource');
    requireValue(
      !pooledResources.includes(resource),
      `Configure ${resource} directly in admission`
    );
  }
  const rules = pooledResources
    .filter(
      (resource) =>
        Object.hasOwn(block, resource) ||
        !resource.endsWith('Api') ||
        (resource === 'githubApi' && github) ||
        env[`HIVE_ADMISSION_${environmentNames[resource]}_SOURCE`] ||
        env[`HIVE_ADMISSION_${environmentNames[resource]}_THRESHOLD`]
    )
    .map((resource) => ruleOf(resource, block[resource], env, budgetSlice))
    .concat(custom.map(([resource, rule]) => ruleOf(resource, rule, env)));
  const minStartIntervalMs = duration(
    block.minStartInterval ?? env.HIVE_ADMISSION_MIN_START_INTERVAL ?? '60s',
    'minStartInterval'
  );
  return {
    mode,
    rules,
    minStartIntervalMs,
    settleMs: duration(
      block.settle ?? minStartIntervalMs,
      'admission settle time'
    ),
    weights: weightsOf(block.weights),
  };
}

export function jobWeight(admission, labels = [], platform = 'github') {
  const gitlab = platform === 'gitlab';
  const weights = gitlab ? admission.weights.tags : admission.weights.labels;
  return Math.max(
    admission.weights.default,
    ...labels.map((label) => {
      const key = gitlab ? label : label.toLowerCase();
      return Object.hasOwn(weights, key) ? weights[key] : 0;
    })
  );
}

async function meminfo(read) {
  const text = await read('/proc/meminfo', 'utf8');
  const field = (name) => {
    const found = text.match(new RegExp(`^${name}:\\s+([0-9]+) kB$`, 'm'));
    requireValue(found, `Missing ${name} in /proc/meminfo`);
    return Number(found[1]) * 1024;
  };
  const total = field('MemTotal');
  return { used: total - field('MemAvailable'), total };
}

async function cgroupMemory(read, slice) {
  const base = `/sys/fs/cgroup/${slicePath(slice)}`;
  const value = async (name) => (await read(`${base}/${name}`, 'utf8')).trim();
  const used = Number(await value('memory.current'));
  const high = await value('memory.high');
  const limit = high === 'max' ? await value('memory.max') : high;
  requireValue(
    Number.isSafeInteger(used) && /^[0-9]+$/.test(limit),
    `Set MemoryHigh or MemoryMax on ${slice} for pooled admission`
  );
  return { used, total: Number(limit) };
}

async function commandReading(run, argv) {
  const value = JSON.parse(await run(argv[0], argv.slice(1)));
  const { used, total, observedAt, activeJobs } = value;
  return { used, total, observedAt, activeJobs };
}

const readers = {
  meminfo: (source, { read }) => meminfo(read),
  cgroup: (source, { read }) => cgroupMemory(read, source.slice),
  async load(source, { read, cpus }) {
    const fields = (await read('/proc/loadavg', 'utf8')).split(' ');
    const index = { load1: 0, load5: 1, load15: 2 }[source.kind];
    return { used: Number(fields[index]), total: cpus };
  },
  async statfs(source, { statfs }) {
    const info = await statfs(source.path);
    return {
      used: (info.blocks - info.bavail) * info.bsize,
      total: info.blocks * info.bsize,
    };
  },
  gitlab(source, { gitlabUsage }) {
    requireValue(gitlabUsage, 'No GitLab pool reports API usage');
    return gitlabUsage();
  },
  github(source, { githubUsage }) {
    requireValue(githubUsage, 'No GitHub pool reports API usage');
    return githubUsage();
  },
  command(source, { run }) {
    requireValue(run, 'Admission probes need a process runner');
    return commandReading(run, source.argv);
  },
};

function validateReading(resource, reading) {
  requireValue(
    Number.isFinite(reading.used) &&
      Number.isFinite(reading.total) &&
      reading.used >= 0 &&
      reading.total > 0 &&
      (reading.observedAt === undefined ||
        Number.isFinite(reading.observedAt)) &&
      (reading.activeJobs === undefined ||
        (Number.isSafeInteger(reading.activeJobs) && reading.activeJobs >= 0)),
    `Invalid ${resource} reading`
  );
}

/** Read `{used, total, observedAt}` for every pooled rule. */
export async function pooledReadings(admission, dependencies = {}) {
  const {
    read = readText,
    statfs = fsStat,
    run,
    cpus = availableParallelism(),
    githubUsage,
    gitlabUsage,
    now = Date.now,
  } = dependencies;
  const readings = {};
  const errors = {};
  for (const { resource, source } of admission.rules) {
    try {
      const reading = await readers[
        source.kind.startsWith('load') ? 'load' : source.kind
      ](source, { read, statfs, run, cpus, githubUsage, gitlabUsage });
      validateReading(resource, reading);
      readings[resource] = {
        ...reading,
        observedAt: reading.observedAt ?? now(),
      };
    } catch (error) {
      errors[resource] = error.message;
    }
  }
  return { readings, errors };
}

/** Reservation of one started job in the units of each reading. */
export function claimOf(resource, limits) {
  return {
    ram: limits.memoryMiB * mebibyte,
    disk: limits.diskMiB * mebibyte,
    cpu: limits.cpuMillis / 1000,
    githubApi: 0,
    gitlabApi: 0,
  }[resource];
}

/** Usage at or above the threshold is throttled, so exactly 61.8% queues. */
export function throttled(used, total, threshold) {
  return used * 10000 >= threshold * total;
}

function reserved(admission, rule, reading, leases) {
  return leases
    .filter(
      (lease) =>
        Number.isFinite(lease.startedAt) &&
        reading.observedAt < lease.startedAt + admission.settleMs
    )
    .reduce(
      (total, lease) =>
        total +
        (lease.weight ?? 1) *
          (rule.claim ?? claimOf(rule.resource, lease.limits) ?? 0),
      0
    );
}

function verdict(admission, readings, errors, leases, now, maxAgeMs) {
  const blocked = [];
  const rejected = [];
  const solo = [];
  const reasons = {};
  for (const rule of admission.rules) {
    const reading = readings[rule.resource];
    if (
      !reading ||
      errors[rule.resource] ||
      now - reading.observedAt > maxAgeMs ||
      reading.observedAt > now
    ) {
      // Missing or stale telemetry fails closed whatever the strategy.
      blocked.push(rule.resource);
      reasons[rule.resource] =
        errors[rule.resource] ?? 'Missing or stale pooled admission reading';
      continue;
    }
    const used = reading.used + reserved(admission, rule, reading, leases);
    if (!throttled(used, reading.total, rule.threshold)) {
      continue;
    }
    const share = `${((used / reading.total) * 100).toFixed(1)}%`;
    reasons[rule.resource] =
      `${rule.resource} usage ${share} is at or above ${rule.threshold / 100}%`;
    if (rule.strategy === 'enqueue') {
      blocked.push(rule.resource);
    } else if (rule.strategy === 'reject') {
      rejected.push(rule.resource);
    } else {
      solo.push(rule.resource);
    }
  }
  return { blocked, rejected, solo, reasons };
}

function leastLoaded(options, leases) {
  const count = (node) => leases.filter((lease) => lease.node === node).length;
  return options.reduce(
    (best, option) =>
      !best || count(option.node) < count(best.node) ? option : best,
    undefined
  );
}

/**
 * Admit queued jobs one at a time against pooled host thresholds.
 * Jobs arrive oldest first: `{id, weight, limits, options}`.
 */
export function selectPooled({
  admission,
  readings,
  errors = {},
  leases,
  jobs,
  now,
  maxAgeMs,
  lastStartAt = 0,
  place = leastLoaded,
}) {
  const selected = [];
  const queued = {};
  const rejected = {};
  const running = [...leases];
  let previous = lastStartAt;
  const hold = (resources, count = 1) => {
    for (const resource of resources) {
      queued[resource] = (queued[resource] ?? 0) + count;
    }
  };
  for (const [index, job] of jobs.entries()) {
    if (now - previous < admission.minStartIntervalMs) {
      hold(['minStartInterval'], jobs.length - index);
      break;
    }
    const state = verdict(admission, readings, errors, running, now, maxAgeMs);
    for (const [resource, reason] of Object.entries(state.reasons)) {
      rejected[`admission/${resource}`] = reason;
    }
    if (state.blocked.length) {
      // Enqueued jobs keep their place; nothing younger overtakes them.
      hold(state.blocked, jobs.length - index);
      break;
    }
    if (state.rejected.length) {
      rejected[`admission/${job.pool ?? 'job'}/${job.id}`] = state.rejected
        .map((name) => state.reasons[name])
        .join('; ');
      continue;
    }
    if (
      state.solo.length &&
      (running.length ||
        Object.values(readings).some(({ activeJobs }) => activeJobs > 0))
    ) {
      hold(state.solo, jobs.length - index);
      break;
    }
    const best = place(job.options, running);
    if (!best) {
      continue;
    }
    const choice = { job: job.id, ...best, weight: job.weight };
    selected.push(choice);
    running.push({ ...choice, startedAt: now, limits: job.limits });
    previous = now;
  }
  return { selected, queued, rejected };
}

/** Prometheus text exposition of the latest controller report. */
export function localMetrics(status) {
  const report = status.report ?? { active: 0, errors: {}, queued: {} };
  const lines = [
    '# HELP hive_local_active_workers Workers leased by the local controller.',
    '# TYPE hive_local_active_workers gauge',
    `hive_local_active_workers ${report.active}`,
    '# HELP hive_local_running Whether the desired controller mode is running.',
    '# TYPE hive_local_running gauge',
    `hive_local_running ${status.desired === 'running' ? 1 : 0}`,
    '# HELP hive_local_admission_errors Errors reported by the latest tick.',
    '# TYPE hive_local_admission_errors gauge',
    `hive_local_admission_errors ${Object.keys(report.errors ?? {}).length}`,
    '# HELP hive_local_queued_jobs Jobs held back by pooled admission, by blocking resource.',
    '# TYPE hive_local_queued_jobs gauge',
  ];
  const resources = new Set([
    ...pooledResources,
    'minStartInterval',
    ...Object.keys(report.queued ?? {}),
  ]);
  for (const resource of resources) {
    lines.push(
      `hive_local_queued_jobs{resource="${resource}"} ${report.queued?.[resource] ?? 0}`
    );
  }
  return `${lines.join('\n')}\n`;
}
