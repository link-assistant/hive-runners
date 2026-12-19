import { strict as assert } from 'node:assert';
import { URL } from 'node:url';
import { describe, it } from 'test-anywhere';
import { fromCompact, parseNotation } from '../src/notation.js';
import {
  admissionConfig,
  basisPoints,
  jobWeight,
  localMetrics,
  pooledReadings,
  selectPooled,
  throttled,
} from '../src/local/pooled.js';

const issueExample = `(admission
  (mode pooled)
  (ram (61.8% enqueue) (source cgroup system-ci.slice))
  (cpu (61.8% enqueue) (source load5))
  (disk (61.8% enqueue) (path /var/lib/docker))
  (githubApi (75% dequeue-one-at-a-time))
  (minStartInterval 60s)
  (weights (default 1) (label heavy 2)))`;

const parsed = (text, env = {}) =>
  admissionConfig(fromCompact(parseNotation(text)).admission, env);

const limits = { cpuMillis: 1000, memoryMiB: 1024, diskMiB: 1024 };
const job = (id, weight = 1) => ({
  id,
  weight,
  limits,
  options: [{ pool: 'ci', node: 'n1', claims: {} }],
});
const gib = 1024 * 1048576;
// CPU and disk rules are on by default; keep them idle unless a test says so.
const idle = (now) => ({
  cpu: { used: 0, total: 4, observedAt: now - 10 },
  disk: { used: 0, total: 100 * gib, observedAt: now - 10 },
});

function plan(admission, used, extra = {}) {
  const now = 1000000;
  return selectPooled({
    admission,
    leases: [],
    jobs: [job('1'), job('2')],
    now,
    maxAgeMs: 10000,
    ...extra,
    readings: {
      ...idle(now),
      ram: { used, total: 1000, observedAt: now - 10 },
      ...extra.readings,
    },
  });
}

const ramOnly = (strategy = 'enqueue', minStartInterval = '60s') =>
  admissionConfig({
    mode: 'pooled',
    ram: [`61.8%`, strategy],
    minStartInterval,
  });

describe('pooled admission configuration', () => {
  it('parses the issue example from Links Notation', () => {
    const admission = parsed(issueExample);
    assert.equal(admission.mode, 'pooled');
    assert.deepEqual(
      admission.rules.map(({ resource, threshold, strategy, source }) => [
        resource,
        threshold,
        strategy,
        source,
      ]),
      [
        ['ram', 6180, 'enqueue', { kind: 'cgroup', slice: 'system-ci.slice' }],
        ['cpu', 6180, 'enqueue', { kind: 'load5' }],
        ['disk', 6180, 'enqueue', { kind: 'statfs', path: '/var/lib/docker' }],
        ['githubApi', 7500, 'dequeue-one-at-a-time', { kind: 'github' }],
      ]
    );
    assert.equal(admission.minStartIntervalMs, 60000);
    assert.equal(jobWeight(admission, ['self-hosted', 'HEAVY']), 2);
    assert.equal(jobWeight(admission, ['ci']), 1);
    assert.equal(jobWeight(admission, ['constructor']), 1);
    assert.equal(jobWeight(admission, ['HEAVY'], 'gitlab'), 1);
    assert.equal(jobWeight(admission, ['heavy'], 'gitlab'), 2);
  });

  it('keeps fixedShare as the default mode', () => {
    assert.deepEqual(admissionConfig(undefined, {}), { mode: 'fixedShare' });
    assert.deepEqual(admissionConfig({ mode: 'fixedShare' }, {}), {
      mode: 'fixedShare',
    });
  });

  it('prefers Links Notation over environment variables over defaults', () => {
    const env = {
      HIVE_ADMISSION_RAM_THRESHOLD: '0.5',
      HIVE_ADMISSION_RAM_STRATEGY: 'reject',
      HIVE_ADMISSION_CPU_THRESHOLD: '90%',
    };
    const fromEnv = admissionConfig({ mode: 'pooled' }, env);
    const rule = (admission, name) =>
      admission.rules.find(({ resource }) => resource === name);
    assert.equal(rule(fromEnv, 'ram').threshold, 5000);
    assert.equal(rule(fromEnv, 'ram').strategy, 'reject');
    assert.equal(rule(fromEnv, 'cpu').threshold, 9000);
    assert.equal(rule(fromEnv, 'disk').threshold, 6180);
    assert.equal(rule(fromEnv, 'githubApi'), undefined);
    const fromFile = admissionConfig(
      { mode: 'pooled', ram: ['70%', 'enqueue'] },
      env
    );
    assert.equal(rule(fromFile, 'ram').threshold, 7000);
    assert.equal(rule(fromFile, 'ram').strategy, 'enqueue');
    const whole = admissionConfig(undefined, {
      HIVE_ADMISSION_CONFIG: issueExample,
    });
    assert.equal(whole.mode, 'pooled');
    assert.equal(whole.rules.length, 4);
  });

  it('rejects invalid thresholds, strategies and sources', () => {
    assert.throws(
      () =>
        admissionConfig(
          { mode: 'pooled' },
          { HIVE_ADMISSION_RAM_JOB_SLICE: 'jobs.slice' }
        ),
      /jobSlice requires cgroup RAM admission/
    );
    assert.throws(
      () =>
        admissionConfig(
          {
            mode: 'pooled',
            ram: {
              source: ['cgroup', 'system-ci.slice'],
              jobSlice: '../outside.slice',
            },
          },
          {}
        ),
      /Invalid job slice/
    );
    assert.throws(() => basisPoints('0%', 'x'), /Invalid x|x/);
    assert.throws(() => basisPoints('101%', 'x'), /x/);
    assert.throws(() => basisPoints(1.5, 'x'), /Invalid x/);
    assert.equal(basisPoints('61.8%', 'x'), 6180);
    assert.equal(basisPoints(0.618, 'x'), 6180);
    assert.throws(
      () => admissionConfig({ mode: 'pooled', ram: ['50%', 'later'] }, {}),
      /Unsupported ram admission strategy later/
    );
    assert.throws(
      () => admissionConfig({ mode: 'shared' }, {}),
      /Unsupported admission mode/
    );
    assert.throws(
      () =>
        admissionConfig(
          { mode: 'pooled', disk: { '50%': 'enqueue', path: 'relative' } },
          {}
        ),
      /absolute disk admission path/
    );
    assert.throws(
      () =>
        admissionConfig(
          { mode: 'pooled', cpu: { '50%': 'enqueue', source: 'load2' } },
          {}
        ),
      /Unsupported cpu admission source load2/
    );
  });
});

describe('pooled admission thresholds', () => {
  it('treats usage at exactly 61.8% as throttled', () => {
    assert.equal(throttled(617, 1000, 6180), false);
    assert.equal(throttled(618, 1000, 6180), true);
    assert.equal(throttled(619, 1000, 6180), true);
    assert.equal(throttled(0.618 * gib, gib, 6180), true);
  });

  it('admits one job below the threshold and queues at or above it', () => {
    const admission = ramOnly();
    const below = plan(admission, 600);
    assert.deepEqual(
      below.selected.map(({ job }) => job),
      ['1']
    );
    assert.deepEqual(below.queued, { minStartInterval: 1 });
    for (const used of [618, 700]) {
      const held = plan(admission, used);
      assert.deepEqual(held.selected, []);
      assert.deepEqual(held.queued, { ram: 2 });
      assert.match(held.rejected['admission/ram'], /at or above 61.8%/);
    }
  });

  it('skips rejected jobs without holding the queue', () => {
    const result = plan(ramOnly('reject', '0s'), 700);
    assert.deepEqual(result.selected, []);
    assert.deepEqual(result.queued, {});
    assert.match(result.rejected['admission/job/1'], /ram usage 70.0%/);
  });

  it('admits dequeue-one-at-a-time jobs only on an idle host', () => {
    const admission = ramOnly('dequeue-one-at-a-time', '0s');
    const busy = plan(admission, 700, {
      leases: [{ id: 'a', node: 'n1', startedAt: 0, limits }],
    });
    assert.deepEqual(busy.selected, []);
    assert.deepEqual(busy.queued, { ram: 2 });
    const idle = plan(admission, 700);
    assert.deepEqual(
      idle.selected.map(({ job }) => job),
      ['1']
    );
  });

  it('fails closed on missing, failed or stale readings', () => {
    const admission = ramOnly();
    const missing = plan(admission, 0, { readings: { ram: undefined } });
    assert.deepEqual(missing.selected, []);
    assert.deepEqual(missing.queued, { ram: 2 });
    const failed = plan(admission, 0, { errors: { ram: 'probe failed' } });
    assert.deepEqual(failed.selected, []);
    assert.equal(failed.rejected['admission/ram'], 'probe failed');
    const stale = plan(admission, 0, {
      readings: { ram: { used: 0, total: 1000, observedAt: 0 } },
    });
    assert.deepEqual(stale.selected, []);
    assert.match(stale.rejected['admission/ram'], /stale/);
  });

  it('requires complete, dated samples before admitting a job', () => {
    const admission = ramOnly('dequeue-one-at-a-time', '0s');
    for (const ram of [
      { used: 0, total: 1000 },
      { used: 0, total: 1000, observedAt: NaN },
      { total: 1000, observedAt: 1000000 },
      { used: 0, total: 0, observedAt: 1000000 },
      { used: 700, total: 1000, observedAt: 1000000, activeJobs: -1 },
    ]) {
      const result = plan(admission, 0, { readings: { ram } });
      assert.deepEqual(result.selected, []);
      assert.deepEqual(result.queued, { ram: 2 });
    }
  });

  it('waits minStartInterval after the previous start', () => {
    const admission = ramOnly();
    const soon = plan(admission, 0, { lastStartAt: 1000000 - 59999 });
    assert.deepEqual(soon.selected, []);
    assert.deepEqual(soon.queued, { minStartInterval: 2 });
    const later = plan(admission, 0, { lastStartAt: 1000000 - 60000 });
    assert.equal(later.selected.length, 1);
  });

  it('counts reservations until the started job shows up in readings', () => {
    const admission = admissionConfig({
      mode: 'pooled',
      ram: ['61.8%', 'enqueue'],
      minStartInterval: '0s',
      settle: '60s',
    });
    const now = 1000000;
    const readings = {
      ...idle(now),
      ram: { used: 0, total: 1.5 * gib, observedAt: now },
    };
    // The first 1 GiB job reserves 66.7% of 1.5 GiB until readings settle.
    const result = selectPooled({
      admission,
      readings,
      leases: [],
      jobs: [job('1'), job('2')],
      now,
      maxAgeMs: 10000,
    });
    assert.deepEqual(
      result.selected.map(({ job: id }) => id),
      ['1']
    );
    assert.deepEqual(result.queued, { ram: 1 });
    const settled = selectPooled({
      admission,
      readings,
      leases: [{ id: 'a', node: 'n1', startedAt: now - 60001, limits }],
      jobs: [job('2')],
      now,
      maxAgeMs: 10000,
    });
    assert.equal(settled.selected.length, 1);
    const weighted = selectPooled({
      admission,
      readings,
      leases: [],
      jobs: [job('3', 2)],
      now,
      maxAgeMs: 10000,
    });
    assert.equal(weighted.selected.length, 1);
    assert.equal(weighted.selected[0].weight, 2);
  });
});

describe('pooled sample freshness and job occupancy', () => {
  it('dates a slow probe from the start of sampling and rejects empty CPU data', async () => {
    const config = admissionConfig(
      { mode: 'pooled', cpu: { source: 'load1' } },
      {}
    );
    const admission = {
      ...config,
      rules: config.rules.filter(({ resource }) => resource === 'cpu'),
    };
    let clock = 980000;
    const result = await pooledReadings(admission, {
      now: () => clock,
      read: async () => {
        clock = 1000000;
        return '0.1 0.1 0.1 1/100 1\n';
      },
    });
    assert.equal(result.readings.cpu.observedAt, 980000);
    assert.deepEqual(plan(admission, 0, result).queued, { cpu: 2 });
    const blank = await pooledReadings(admission, { read: async () => '\n' });
    assert.match(blank.errors.cpu, /Invalid cpu reading/);
  });

  it('checks external work in a job slice when a separate quota throttles', async () => {
    const admission = parsed(
      `(admission (mode pooled) (minStartInterval 0s)
        (ram (source cgroup system-ci.slice) (jobSlice system-ci-jobs.slice))
        (gitlabApi (75% dequeue-one-at-a-time)))`,
      { HIVE_ADMISSION_RAM_JOB_SLICE: 'other.slice' }
    );
    const base = '/sys/fs/cgroup/system.slice/system-ci.slice';
    const events = `${base}/system-ci-jobs.slice/cgroup.events`;
    const files = {
      [`${base}/memory.current`]: '10\n',
      [`${base}/memory.high`]: '1000\n',
      '/proc/loadavg': '0.1 0.1 0.1 1/100 1\n',
      [events]: 'populated 1\nfrozen 0\n',
    };
    const sample = async (used = 75) =>
      plan(
        admission,
        0,
        await pooledReadings(admission, {
          now: () => 1000000,
          read: async (path) => {
            if (!Object.hasOwn(files, path)) {
              throw new Error('Missing fixture');
            }
            return files[path];
          },
          statfs: async () => ({ blocks: 100, bavail: 100, bsize: gib }),
          gitlabUsage: async () => ({ used, total: 100 }),
        })
      );
    assert.deepEqual((await sample()).queued, { gitlabApi: 2 });
    assert.ok((await sample(74)).selected.length > 0);
    for (const invalid of ['', 'populated 2', 'populated 0\npopulated 1']) {
      files[events] = invalid;
      assert.deepEqual((await sample()).queued, { ram: 2 });
    }
    delete files[events];
    assert.deepEqual((await sample()).queued, { ram: 2 });
    files[events] = 'populated 0\n';
    assert.equal((await sample()).selected.length, 1);
    for (const invalid of ['\n', '0x10', '1e2']) {
      files[`${base}/memory.current`] = invalid;
      assert.deepEqual((await sample()).queued, { ram: 2 });
    }
  });
});

describe('pooled admission probes', () => {
  it('holds GitLab starts at the configured API threshold and fails closed on missing quota', async () => {
    const admission = admissionConfig(
      { mode: 'pooled', gitlabApi: ['75%', 'enqueue'] },
      {}
    );
    const { readings } = await pooledReadings(admission, {
      gitlabUsage: async () => ({ used: 75, total: 100 }),
      now: () => 1000000,
      read: async () => '',
      statfs: async () => ({}),
    });
    assert.deepEqual(
      plan(admission, 0, { readings: { gitlabApi: readings.gitlabApi } })
        .queued,
      { gitlabApi: 2 }
    );
    assert.deepEqual(plan(admission, 0).queued, { gitlabApi: 2 });
  });
  it('uses custom resource reservations and rejects stale probe timestamps', async () => {
    const config = admissionConfig(
      {
        mode: 'pooled',
        minStartInterval: 0,
        resources: { 'build-cache': { threshold: '60%', claim: 20 } },
      },
      { HIVE_ADMISSION_BUILD_CACHE_SOURCE: '["command","/probe"]' }
    );
    const rule = config.rules.find(
      ({ resource }) => resource === 'build-cache'
    );
    const admission = { ...config, rules: [rule], settleMs: 100 };
    const { readings, errors } = await pooledReadings(admission, {
      run: async () => '{"used":40,"total":100,"observedAt":1000}',
      now: () => 1010,
    });
    assert.deepEqual(errors, {});
    assert.equal(readings['build-cache'].observedAt, 1000);
    const jobs = ['first', 'second'].map((id) => ({
      id,
      weight: 1,
      limits: {},
      options: [{ node: 'one' }],
    }));
    const select = (now) =>
      selectPooled({
        admission,
        readings,
        jobs,
        leases: [],
        now,
        maxAgeMs: 50,
      });
    assert.equal(select(1010).selected.length, 1);
    assert.deepEqual(select(1010).queued, { 'build-cache': 1 });
    assert.deepEqual(select(1100).queued, { 'build-cache': 2 });
  });

  it('reads cgroup memory against MemoryHigh and falls back to MemoryMax', async () => {
    const files = {
      '/sys/fs/cgroup/system.slice/system-ci.slice/memory.current': '400\n',
      '/sys/fs/cgroup/system.slice/system-ci.slice/memory.high': 'max\n',
      '/sys/fs/cgroup/system.slice/system-ci.slice/memory.max': '1000\n',
      '/proc/loadavg': '0.50 3.00 1.00 1/100 1\n',
    };
    const read = async (path) => {
      if (!(path in files)) {
        throw new Error(`ENOENT ${path}`);
      }
      return files[path];
    };
    const admission = admissionConfig(
      {
        mode: 'pooled',
        ram: { '61.8%': 'enqueue', source: ['cgroup', 'system-ci.slice'] },
        cpu: { '61.8%': 'enqueue', source: 'load5' },
        disk: { '61.8%': 'enqueue', path: '/var/lib/docker' },
        githubApi: ['75%', 'dequeue-one-at-a-time'],
      },
      {}
    );
    const result = await pooledReadings(admission, {
      read,
      cpus: 4,
      now: () => 5,
      statfs: async () => ({ blocks: 100, bavail: 25, bsize: 4096 }),
      githubUsage: async () => ({ used: 10, total: 5000 }),
    });
    assert.deepEqual(result.errors, {});
    assert.deepEqual(result.readings, {
      ram: { used: 400, total: 1000, observedAt: 5 },
      cpu: { used: 3, total: 4, observedAt: 5 },
      disk: { used: 75 * 4096, total: 100 * 4096, observedAt: 5 },
      githubApi: { used: 10, total: 5000, observedAt: 5 },
    });
    files['/sys/fs/cgroup/system.slice/system-ci.slice/memory.high'] = '800\n';
    const high = await pooledReadings(admission, {
      read,
      cpus: 4,
      statfs: async () => ({ blocks: 0, bavail: 0, bsize: 4096 }),
    });
    assert.equal(high.readings.ram.total, 800);
    assert.match(high.errors.disk, /Invalid disk reading/);
    assert.match(high.errors.githubApi, /No GitHub pool/);
  });

  it('reads custom command probes as JSON {used,total}', async () => {
    const admission = admissionConfig(
      {
        mode: 'pooled',
        ram: { '50%': 'enqueue', source: ['command', '/usr/bin/probe', 'ram'] },
        cpu: { '50%': 'enqueue', source: 'load1' },
        disk: { '50%': 'enqueue', path: '/' },
      },
      {}
    );
    const calls = [];
    const result = await pooledReadings(admission, {
      run: async (command, args) => {
        calls.push([command, ...args]);
        return '{"used":1,"total":2}';
      },
      read: async () => 'garbage',
      statfs: async () => ({ blocks: 10, bavail: 10, bsize: 1 }),
      cpus: 2,
    });
    assert.deepEqual(calls, [['/usr/bin/probe', 'ram']]);
    assert.equal(result.readings.ram.used, 1);
    assert.match(result.errors.cpu, /Invalid cpu reading/);
  });
});

describe('pooled admission in the local controller', () => {
  it('admits one job per interval, reserves it and reports queued work', async () => {
    const { mkdtemp, readFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { startLocal } = await import('../src/local/controller.js');
    const directory = await mkdtemp(join(tmpdir(), 'hive-pooled-test-'));
    try {
      const config = JSON.parse(
        await readFile(
          new URL(
            '../examples/hive-runners/local/config.example.json',
            import.meta.url
          )
        )
      );
      config.controllerStorage = directory;
      config.pools['local-builds'].tokenFile = join(directory, 'token');
      config.pools['local-builds'].slots = 3;
      config.admission = {
        mode: 'pooled',
        ram: { '61.8%': 'enqueue', source: ['command', '/probe', 'ram'] },
        cpu: { '61.8%': 'enqueue', source: ['command', '/probe', 'cpu'] },
        disk: { '61.8%': 'enqueue', source: ['command', '/probe', 'disk'] },
        minStartInterval: '60s',
      };
      let clock = 1000000;
      let ram = 100;
      const workers = new Map();
      const sample = (id) => {
        const target = config.scopes[id];
        return {
          identity: target.identity,
          observedAt: clock,
          resources: Object.fromEntries(
            Object.entries(target.resources).map(([key, identity]) => [
              key,
              { identity, total: 10000, available: 10000 },
            ])
          ),
        };
      };
      const opts = {
        once: true,
        acquireLock: async () => async () => {},
        now: () => clock,
        env: {},
        run: async (command, [resource]) =>
          JSON.stringify({ used: resource === 'ram' ? ram : 0, total: 1000 }),
        monitor: () => Promise.resolve(sample('workstation')),
        backendFactory: () => ({
          inspect: () => Promise.resolve({}),
          ready: () => Promise.resolve(),
          sample: () => Promise.resolve(sample('engine')),
          list: () => Promise.resolve([...workers.values()]),
          launch: (_pool, lease) =>
            Promise.resolve(
              workers.set(lease.id, { id: lease.id, state: 'live' })
            ),
          remove: (lease) => Promise.resolve(workers.delete(lease.id)),
        }),
        providerFactory: () =>
          Promise.resolve({
            queued: () =>
              Promise.resolve([
                { id: 'a', labels: [] },
                { id: 'b', labels: [] },
              ]),
            apiUsage: () => Promise.resolve({ used: 10, total: 5000 }),
            register: () => Promise.resolve('ticket'),
            cleanup: () => Promise.resolve(),
          }),
      };
      const state = join(directory, 'state');
      for (const invalid of [
        undefined,
        { ...sample('workstation'), observedAt: clock - 10001 },
        { ...sample('workstation'), identity: 'wrong-host' },
      ]) {
        const refused = await startLocal(config, state, {
          ...opts,
          monitor: async () => invalid,
        });
        assert.equal(refused.active, 0);
        assert.equal(workers.size, 0);
      }
      const first = await startLocal(config, state, opts);
      assert.equal(first.active, 1);
      assert.deepEqual(first.queued, { minStartInterval: 1 });
      clock += 30000;
      assert.deepEqual((await startLocal(config, state, opts)).queued, {
        minStartInterval: 1,
      });
      clock += 30000;
      ram = 700;
      const blocked = await startLocal(config, state, opts);
      assert.equal(blocked.active, 1);
      assert.deepEqual(blocked.queued, { ram: 1 });
      ram = 100;
      const second = await startLocal(config, state, opts);
      assert.equal(second.active, 2);
      const saved = JSON.parse(
        await readFile(join(state, 'controller.json'), 'utf8')
      );
      assert.deepEqual(
        saved.leases.map(({ job: id, startedAt }) => [id, startedAt]),
        [
          ['a', 1000000],
          ['b', 1060000],
        ]
      );
      assert.equal(saved.lastStartAt, 1060000);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('pooled admission metrics', () => {
  it('exports queued jobs per blocking resource', () => {
    const text = localMetrics({
      desired: 'running',
      report: {
        active: 2,
        errors: { 'admission/ram': 'ram usage 70.0% is at or above 61.8%' },
        queued: { ram: 3, minStartInterval: 1 },
      },
    });
    assert.match(text, /^hive_local_active_workers 2$/m);
    assert.match(text, /^hive_local_running 1$/m);
    assert.match(text, /^hive_local_admission_errors 1$/m);
    assert.match(text, /^hive_local_queued_jobs\{resource="ram"\} 3$/m);
    assert.match(text, /^hive_local_queued_jobs\{resource="cpu"\} 0$/m);
    assert.match(
      text,
      /^hive_local_queued_jobs\{resource="minStartInterval"\} 1$/m
    );
    assert.match(
      localMetrics({ desired: 'stopped', report: null }),
      /^hive_local_running 0$/m
    );
  });
});
