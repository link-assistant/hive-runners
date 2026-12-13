import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import { describe, it } from 'test-anywhere';
import { hostBudgetConfig } from '../src/budget.js';
import { validateConfig } from '../src/config.js';
import { capacityPlan, deploy } from '../src/infrastructure.js';
import { fromCompact, parseNotation } from '../src/notation.js';
import { budgetHost, persistentHost } from '../src/persistent.js';
import { matchesInfrastructureOom, retryJobs } from '../src/retry-jobs.js';

const digest = 'a'.repeat(64);
const input = fromCompact(
  parseNotation(`
(version 1)
(hostBudget (slice system-ci.slice) (memoryHigh 7G) (memoryMax 8G) (cpuQuota 600%) (cpuWeight 20) (ioWeight 20) (swapMax 0)
  (runnerSlice (perRunnerMiB 256)))
(pool deploy (kind persistent) (scope org/repo) (count 4) (version 2.330.0) (sha256 ${digest})
  (restart idleOnly) (containerMode hostDocker) (hostLabel true))
`)
);
const metadata = { ip: '192.0.2.1', knownHosts: 'fixture host key' };
const options = {
  name: 'deploy',
  machine: 'node-1',
  prefix: 'hive',
  ...metadata,
};
const response = (data) => new globalThis.Response(JSON.stringify(data));
const playbook = async (command, args, { env }) => {
  assert.equal(command, 'ansible-playbook');
  return {
    path: args[2],
    env,
    vars: JSON.parse(await readFile(args.at(-1).slice(1), 'utf8')),
  };
};

describe('persistent and host Docker deployment', () => {
  it('normalizes issue-style notation and applies the budget before the runners', async () => {
    const config = validateConfig(input);
    assert.deepEqual(validateConfig(config), config);
    assert.deepEqual(capacityPlan(input).deploy, {
      runnersPerMachine: 4,
      kind: 'persistent',
    });
    assert.throws(
      () => hostBudgetConfig({ memoryHigh: '8G', memoryMax: '7G' }),
      /must not exceed/
    );
    const order = [];
    assert.equal(
      await deploy(input, {
        inventory: { 'node-1': { ...metadata, pool: 'deploy' } },
        env: {},
        applyBudget: async (budget, machine, inventory, details) => {
          order.push('budget');
          assert.equal(machine, 'node-1');
          assert.equal(budget.slice, 'system-ci.slice');
          assert.equal(details.runners, 4);
          const { vars } = await budgetHost({ run: playbook, env: {} })(
            budget,
            machine,
            inventory,
            details
          );
          assert.equal(vars.hive_budget_properties.MemoryHigh, '7G');
          assert.equal(vars.hive_budget_properties.MemorySwapMax, '0');
          assert.equal(vars.hive_budget_runner_properties.MemoryMax, '1024M');
        },
        applyPersistent: async (pool, target) => {
          order.push('runner');
          let call;
          await persistentHost({
            env: { HIVE_GITHUB_TOKEN: 'fixture-token' },
            fetcher: async () => response({ id: 1, private: true }),
            run: async (...args) => {
              call = await playbook(...args);
              return '';
            },
          })(pool, target);
          assert.match(call.path, /persistent\.yml$/);
          assert.equal(
            call.vars.hive_persistent.instancePrefix,
            'hive-deploy-node-1'
          );
          assert.equal(
            call.vars.hive_persistent.slice,
            'system-ci-runners.slice'
          );
          assert.equal(
            call.vars.hive_persistent.cgroupParent,
            'system-ci.slice'
          );
          assert.deepEqual(call.vars.hive_persistent.labels, [
            'deploy',
            'node-1',
          ]);
          assert.equal(call.env.HIVE_PERSISTENT_TOKEN, 'fixture-token');
          assert.ok(!JSON.stringify(call.vars).includes('fixture-token'));
        },
      }),
      1
    );
    assert.deepEqual(order, ['budget', 'runner']);
    const pool = config.persistentPools.deploy;
    await assert.rejects(
      persistentHost({
        env: { HIVE_GITHUB_TOKEN: 'fixture-token' },
        fetcher: async () => response({ id: 1, private: false }),
        run: async () => assert.fail('public runner was deployed'),
      })(pool, options),
      /private/
    );
  });
});

describe('host Docker adapter', () => {
  it('tags runner-created containers and image volumes, preserving entrypoint args', async () => {
    const home = await mkdtemp(join(tmpdir(), 'hive-docker-args-'));
    try {
      const adapter = join(home, 'docker');
      const engine = join(home, 'engine');
      const state = join(home, 'job');
      await writeFile(
        adapter,
        await readFile('src/assets/ansible/host-docker.sh'),
        { mode: 0o700 }
      );
      await writeFile(
        engine,
        `#!/bin/bash
case "$1" in
  volume) printf '%s\\n' managed-volume ;;
  image) printf '%s\\n' /data ;;
  *) printf '%s\\n' "$@" ;;
esac
`,
        { mode: 0o700 }
      );
      const env = {
        PATH: process.env.PATH,
        HIVE_REAL_DOCKER: engine,
        HIVE_JOB_STATE: state,
        HIVE_CGROUP_PARENT: 'system-ci.slice',
        GITHUB_REPOSITORY: 'org/repo',
        GITHUB_RUN_ID: '12',
        GITHUB_RUN_ATTEMPT: '2',
        GITHUB_JOB: 'build',
        RUNNER_NAME: 'node-1',
      };
      execFileSync(adapter, ['job-start'], { env });
      const command = [
        'create',
        '--name',
        'build',
        '--label',
        'abcdef',
        '--memory=64m',
        '-e',
        'GITHUB_ACTIONS=true',
        'fixture:1',
        '--volume',
        'argument',
      ];
      const argumentsSeen = execFileSync(adapter, command, {
        env,
        encoding: 'utf8',
      })
        .trim()
        .split('\n');
      assert.ok(argumentsSeen.includes('hive-runners.net/job=build'));
      assert.ok(argumentsSeen.includes('system-ci.slice'));
      assert.ok(argumentsSeen.includes('managed-volume:/data'));
      assert.deepEqual(argumentsSeen.slice(-3), command.slice(-3));
      const manual = ['run', 'fixture:1', '--volume', 'argument'];
      assert.deepEqual(
        execFileSync(adapter, manual, { env, encoding: 'utf8' })
          .trim()
          .split('\n'),
        manual
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('infrastructure retries', () => {
  it('retries only matching infrastructure evidence from a trusted private repository', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hive-job-evidence-'));
    try {
      const run = {
        id: 100,
        run_attempt: 2,
        conclusion: 'failure',
        status: 'completed',
        head_repository: { full_name: 'org/repo' },
      };
      const record = {
        repository: 'ORG/REPO',
        run: '100',
        attempt: '2',
        job: 'build',
        runner: 'node-1',
        oomKill: 1,
        infrastructureOom: true,
      };
      await writeFile(
        join(directory, '2487d8ae-0143-4f4b-ba1d-de5972aab152.json'),
        JSON.stringify(record)
      );
      assert.equal(
        matchesInfrastructureOom(
          [{ ...record, attempt: '1' }],
          'org/repo',
          run,
          {
            runner_name: 'node-1',
            name: 'build',
          }
        ),
        false
      );
      const requests = [];
      const log = [];
      const results = await retryJobs(
        { scope: 'org/repo', workflow: 'ci.yml', directory },
        {
          env: { HIVE_GITHUB_TOKEN: 'fixture-token' },
          log: (message) => log.push(message),
          fetcher: async (url, { method }) => {
            const path = new URL(url).pathname;
            requests.push([method, path]);
            if (path.endsWith('/repo')) {
              return response({ private: true });
            }
            if (path.endsWith('/ci.yml/runs')) {
              return response({
                workflow_runs: [run, { ...run, id: 101, run_attempt: 3 }],
              });
            }
            if (path.endsWith('/100')) {
              return response(run);
            }
            if (path.endsWith('/jobs')) {
              return response({
                jobs: [
                  {
                    name: 'build',
                    runner_name: 'node-1',
                    conclusion: 'failure',
                    steps: [{}],
                  },
                ],
              });
            }
            if (method === 'POST' && path.endsWith('/rerun-failed-jobs')) {
              return response({});
            }
            assert.fail(JSON.stringify([method, path]));
          },
        }
      );
      assert.equal(results[0].action, 'rerun');
      assert.deepEqual(results[0].infrastructureOom, ['build']);
      assert.equal(results[1].action, 'skip');
      assert.match(log.join('\n'), /attempt 3 reached the limit/);
      assert.equal(requests.filter(([method]) => method === 'POST').length, 1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
