import { createHash } from 'node:crypto';
import { fileURLToPath, URL } from 'node:url';
import { hostBudgetConfig, budgetVariables } from './budget.js';
import {
  githubScope,
  gitlabScope,
  httpsOrigin,
  integer,
  match,
  object,
  requireValue,
  slug,
} from './config.js';
import { githubToken, githubClient } from './github.js';
import { gitlabRunnerAuth } from './gitlab.js';
import { gitlabBindings } from './gitlab-bindings.js';
import { customLabels, labelSettings } from './labels.js';
import { runPlaybook } from './playbook.js';
import { runProcess } from './process.js';

const asset = (name) =>
  fileURLToPath(new URL(`./assets/ansible/${name}`, import.meta.url));

export function persistentPool(input, name) {
  const pool = object(input, name);
  match(name, slug, 'persistent pool name');
  const platform = match(
    pool.platform ?? 'github',
    /^(github|gitlab)$/,
    'persistent platform'
  );
  const scope = match(
    pool.scope,
    platform === 'gitlab' ? gitlabScope : githubScope,
    'persistent runner repository'
  );
  requireValue(
    scope.includes('/'),
    'Persistent runners require a private repository scope'
  );
  const sha256 =
    typeof pool.sha256 === 'string'
      ? { amd64: pool.sha256 }
      : object(pool.sha256, 'runner SHA-256');
  for (const [arch, sha] of Object.entries(sha256)) {
    match(arch, /^(amd64|arm64)$/, 'runner archive architecture');
    match(sha, /^[a-f0-9]{64}$/, 'runner archive SHA-256');
  }
  requireValue(
    Object.keys(sha256).length,
    'Pin at least one runner archive SHA-256'
  );
  const label = match(pool.label ?? name, slug, 'persistent runner label');
  requireValue(
    !pool.gitlabRunners || pool.hostLabel,
    'gitlabRunners bindings require hostLabel true'
  );
  return {
    kind: 'persistent',
    platform,
    ...persistentGitlabSettings(pool, platform),
    scope,
    label,
    ...labelSettings(pool, label),
    count: integer(pool.count ?? 1, 0, 64, 'persistent runners per host'),
    version: match(
      pool.version,
      /^v?[0-9]+\.[0-9]+\.[0-9]+$/,
      'runner release version'
    ).replace(/^v/, ''),
    sha256,
    restart: match(
      pool.restart ?? 'idleOnly',
      /^idleOnly$/,
      'persistent runner restart policy'
    ),
    ...(pool.prefix === undefined
      ? {}
      : { prefix: match(pool.prefix, slug, 'persistent runner prefix') }),
    pollSeconds: integer(
      pool.pollSeconds ?? 10,
      1,
      300,
      'idle poll interval in seconds'
    ),
    waitSeconds: integer(
      pool.waitSeconds ?? 600,
      1,
      86400,
      'maximum idle wait in seconds'
    ),
    tokenEnv: match(
      pool.tokenEnv ?? 'HIVE_GITHUB_TOKEN',
      /^[A-Z_][A-Z0-9_]*$/,
      'persistent runner token variable'
    ),
    ...(pool.slice === undefined
      ? {}
      : { slice: hostBudgetConfig({ slice: pool.slice }).slice }),
    containerMode: match(
      pool.containerMode ?? 'process',
      /^(process|hostDocker)$/,
      'persistent runner container mode'
    ),
  };
}

export function instancePrefix(fleetPrefix, name, machine) {
  const prefix = `${fleetPrefix}-${name}-${machine}`;
  if (prefix.length <= 59) {
    return prefix;
  }
  return `${prefix.slice(0, 46)}-${createHash('sha256').update(prefix).digest('hex').slice(0, 12)}`;
}

function playbookHost(machine, { ip, user }) {
  return {
    all: {
      hosts: {
        [machine]: {
          ansible_host: ip,
          ansible_user: match(
            user ?? 'root',
            /^[a-z_][a-z0-9_-]{0,31}$/,
            'SSH user'
          ),
        },
      },
    },
  };
}

export function budgetHost({ run = runProcess, env = process.env } = {}) {
  return (budget, machine, metadata, options) =>
    runPlaybook({
      run,
      env,
      path: asset('host-budget.yml'),
      tags: 'deploy',
      inventory: playbookHost(machine, metadata),
      knownHosts: metadata.knownHosts,
      variables: budgetVariables(budget, options),
    });
}

export function persistentHost({
  run = runProcess,
  env = process.env,
  fetcher,
} = {}) {
  return async (pool, { name, machine, prefix, budget, ...metadata }) => {
    const gitlab = pool.platform === 'gitlab';
    const { auth, token } = await persistentAuthentication(
      pool,
      { env, fetcher, run },
      { name, machine, ...metadata }
    );
    await runPlaybook({
      run,
      env,
      path: asset(gitlab ? 'gitlab-persistent.yml' : 'persistent.yml'),
      tags: 'deploy',
      inventory: playbookHost(machine, metadata),
      knownHosts: metadata.knownHosts,
      variables: {
        hive_persistent: {
          ...pool,
          ...(gitlab ? pool.gitlabRunners?.[machine] : {}),
          certificates: Object.fromEntries(
            Object.entries(auth).filter(([key]) => key !== 'runner-token')
          ),
          instancePrefix: instancePrefix(pool.prefix ?? prefix, name, machine),
          labels: (gitlab ? (labels) => labels : customLabels)([
            ...pool.labels,
            ...(pool.hostLabel ? [machine] : []),
          ]),
          slice:
            pool.slice ??
            budget?.runnerSlice?.slice ??
            budget?.slice ??
            'system.slice',
          cgroupParent: budget?.slice ?? '',
        },
      },
      secrets: { HIVE_PERSISTENT_TOKEN: token },
    });
  };
}

function persistentGitlabSettings(pool, platform) {
  return platform === 'gitlab'
    ? {
        gitlabUrl: httpsOrigin(
          pool.gitlabUrl ?? 'https://gitlab.com',
          'GitLab server'
        ),
        gitlabScopeType: 'project',
        ...gitlabBindings(pool.gitlabRunners),
        gitlabRunnerId: pool.gitlabRunners
          ? undefined
          : integer(
              pool.gitlabRunnerId,
              1,
              Number.MAX_SAFE_INTEGER,
              'GitLab runner ID'
            ),
        credentialsEnv: match(
          pool.credentialsEnv ?? 'HIVE_GITLAB_RUNNER_TOKEN',
          /^[A-Z_][A-Z0-9_]*$/,
          'runner token variable'
        ),
        groupTokenEnv: match(
          pool.groupTokenEnv ?? 'HIVE_GITLAB_TOKEN',
          /^[A-Z_][A-Z0-9_]*$/,
          'administrator token variable'
        ),
        ...(pool.gitlabCAEnv
          ? {
              gitlabCAEnv: match(
                pool.gitlabCAEnv,
                /^[A-Z_][A-Z0-9_]*$/,
                'GitLab CA variable'
              ),
            }
          : {}),
        runnerImage: match(
          pool.runnerImage ?? 'alpine:3.25.1',
          /^[a-z0-9][a-zA-Z0-9./:_@-]{0,254}$/,
          'job image'
        ),
      }
    : {};
}

async function persistentAuthentication(
  pool,
  { env, fetcher, run },
  { name, machine, ip }
) {
  const gitlab = pool.platform === 'gitlab';
  const binding = pool.gitlabRunners?.[machine];
  requireValue(
    !gitlab || !pool.hostLabel || binding,
    `Missing GitLab runner identity for host ${machine}`
  );
  const labels = [...pool.labels, ...(pool.hostLabel ? [machine] : [])];
  const auth = gitlab
    ? await gitlabRunnerAuth(
        { ...pool, ...binding, labels, profile: name },
        { env, fetcher },
        { ip }
      )
    : {};
  const token = gitlab
    ? auth['runner-token']
    : await githubToken(env, pool.tokenEnv, run);
  if (!gitlab) {
    await githubClient(token, fetcher).requirePrivateRepo(pool.scope);
  }
  return { auth, token };
}
