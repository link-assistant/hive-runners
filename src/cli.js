import { URL } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { parseArgs } from 'node:util';
import { runnerAccount } from './account.js';
import {
  githubScope,
  gitlabScope,
  loadConfig,
  match,
  requireValue,
  secret,
  slug,
} from './config.js';
import { githubClient, githubToken } from './github.js';
import { gitlabClient } from './gitlab.js';
import {
  capacityPlan,
  deploy,
  renderInfrastructure,
  resetCluster,
} from './infrastructure.js';
import { formatNotation, parseNotation, readData } from './notation.js';
import { propose } from './proposal.js';
import { providerClient } from './providers.js';

const commands = {
  init: ['[--config FILE]', 'Write an example runner configuration.'],
  render: [
    '[--config FILE] [--directory DIR]',
    'Write Terraform, Ansible and runner chart values under hive-managed.',
  ],
  deploy: [
    '[--config FILE] (--inventory FILE | --apply-infra) [--directory DIR]',
    'Deploy GitHub and GitLab pools to SSH inventory hosts, optionally after applying Terraform.',
  ],
  'reset-cluster': [
    '[--config FILE] --inventory FILE',
    'Remove k3s and its local cluster state from the configured inventory hosts.',
  ],
  capacity: [
    '[--config FILE] [--shared POOL[,POOL]]',
    'Calculate job requirements and minimum and recommended machine capacity.',
  ],
  proposal: [
    '[--config FILE] [--base BRANCH] [--branch hive/NAME]',
    'Push an isolated configuration branch and open a draft pull request.',
  ],
  'github-runners': ['--scope ORG[/REPO]', 'List GitHub self-hosted runners.'],
  'github-groups': ['--scope ORG', 'List GitHub organization runner groups.'],
  'github-group': [
    '--scope ORG --name GROUP --repositories REPO[,REPO]',
    'Configure a runner group for selected private repositories.',
  ],
  'github-labels': [
    '--scope ORG[/REPO] --id RUNNER_ID --labels LABEL[,LABEL]',
    'Replace the custom labels on a directly registered runner.',
  ],
  'retry-jobs': [
    '--scope PATH --workflow WORKFLOW_OR_PIPELINE_ID [--platform github|gitlab] [--origin HTTPS_URL] [--evidence-dir DIR]',
    'Retry GitHub infrastructure failures with evidence, or failed GitLab infrastructure jobs (at most two retries).',
  ],
  'gitlab-runners': [
    '--scope PATH [--kind project|group] [--origin HTTPS_URL]',
    'List runners for a private GitLab project or group.',
  ],
  'gitlab-create': [
    '--scope PATH --name TAG [--labels TAG[,TAG]] [--kind project|group] [--origin HTTPS_URL]',
    'Create a private, tag-only GitLab runner and print its one-time credential.',
  ],
  'gitlab-tag': [
    '--id RUNNER_ID (--name TAG | --labels TAG[,TAG]) [--origin HTTPS_URL]',
    'Replace a GitLab runner’s tags with the configured tag and disable untagged jobs.',
  ],
  'provider-list': [
    '--name PROVIDER [--config FILE]',
    'List compute instances through the configured provider API.',
  ],
  'account-offer': [
    '--origin HTTPS_URL',
    'Show the runner pool and its credit.',
  ],
  'account-activate': [
    '--origin HTTPS_URL --minutes MINUTES [--max-cents CENTS]',
    'Activate the runner pool for up to one hour.',
  ],
  'account-stop': ['--origin HTTPS_URL', 'End the runner pool activation.'],
  'account-checkout': [
    '--origin HTTPS_URL --cents CENTS --request-id UUID',
    'Start a Stripe Checkout session to add runner credit.',
  ],
  serve: [
    '[--config FILE]',
    'Start the fleet reconciler, landing page, and optional customer portal.',
  ],
  'local-probe': [
    '(--storage DIR | --docker-context NAME --monitor-image IMAGE)',
    'Read physical host or Docker VM measurements and filesystem identities.',
  ],
  'local-start': [
    '[--config FILE] [--state DIRECTORY] [--once]',
    'Run one local private-worker controller in the foreground.',
  ],
  'local-status': [
    '[--state DIRECTORY]',
    'Show desired mode, active leases and the latest admission errors.',
  ],
  'local-metrics': [
    '[--state DIRECTORY]',
    'Print Prometheus metrics, including jobs queued per blocking resource.',
  ],
  'local-drain': [
    '[--state DIRECTORY]',
    'Pause new admissions and let admitted workers finish.',
  ],
  'local-resume': [
    '[--state DIRECTORY]',
    'Allow the local controller to admit workers again.',
  ],
  'local-stop': [
    '[--state DIRECTORY]',
    'Request a graceful drain followed by controller shutdown.',
  ],
  'migrate-state': [
    '--from SQLITE_FILE --state DIRECTORY',
    'Import a stopped installation’s SQLite ledger into a new Links store.',
  ],
  docs: [
    '[--output FILE]',
    'Generate the Markdown reference from this command registry.',
  ],
};

const optionsByCommand = Object.fromEntries(
  Object.entries(commands).map(([name, [usage]]) => [
    name,
    Object.fromEntries(
      [...usage.matchAll(/--([a-z-]+)/g)].map(([, option]) => [
        option,
        {
          type: ['apply-infra', 'once'].includes(option) ? 'boolean' : 'string',
        },
      ])
    ),
  ])
);

export function cliReference() {
  return [
    '# Hive Runners CLI reference',
    '',
    'Generated by `hive-runners docs`. Command options use the long forms below.',
    'The default configuration is `hive-runners.lino`. Use `--json` for JSON command output.',
    '',
    ...Object.entries(commands).flatMap(([name, [syntax, description]]) => [
      `## ${name}`,
      '',
      description,
      '',
      '```text',
      `hive-runners ${name} ${syntax}`,
      '```',
      '',
    ]),
  ].join('\n');
}

function help() {
  return [
    'Usage: hive-runners <command> [options]',
    'Options: --json for JSON command output',
    '',
    ...Object.entries(commands).map(
      ([name, [syntax]]) => `  ${name} ${syntax}`
    ),
  ].join('\n');
}

async function githubCommand(command, options, { env, fetcher, run }) {
  const scope = match(options.scope, githubScope, 'GitHub scope');
  const client = githubClient(await githubToken(env, undefined, run), fetcher);
  if (command === 'github-runners') {
    return client.listRunners(scope);
  }
  if (command === 'github-labels') {
    requireValue(
      typeof options.labels === 'string',
      'Pass --labels with comma-separated custom labels'
    );
    return client.setLabels(
      scope,
      Number(options.id),
      options.labels === ''
        ? []
        : options.labels
            .split(',')
            .map((label) =>
              match(label, /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, 'label')
            )
    );
  }
  requireValue(
    !scope.includes('/'),
    'Runner group commands require an organization scope'
  );
  if (command === 'github-groups') {
    return client.listGroups(scope);
  }
  return client.ensureGroup(
    scope,
    options.name,
    (options.repositories ?? '').split(',').filter(Boolean)
  );
}

async function gitlabCommand(command, options, { env, fetcher }) {
  const client = gitlabClient(
    options.origin ?? 'https://gitlab.com',
    secret('HIVE_GITLAB_TOKEN', env),
    fetcher
  );
  if (command === 'gitlab-tag') {
    return client.configureRunner(
      Number(options.id),
      options.labels === undefined ? options.name : options.labels.split(',')
    );
  }
  const scope = match(options.scope, gitlabScope, 'GitLab scope');
  const kind = match(
    options.kind ?? 'project',
    /^(project|group)$/,
    'GitLab scope type'
  );
  if (command === 'gitlab-create') {
    return client.createRunner(
      scope,
      kind,
      options.labels === undefined ? options.name : options.labels.split(',')
    );
  }
  await client.privateScope(scope, kind);
  return client.listRunners(scope, kind);
}

function accountCommand(command, options, { env, fetcher }) {
  const account = runnerAccount(
    options.origin,
    secret('HIVE_ACCOUNT_KEY', env),
    {
      fetcher,
    }
  );
  if (command === 'account-offer') {
    return account.offer();
  }
  if (command === 'account-activate') {
    return account.offer().then((offer) =>
      account.activate(Number(options.minutes), {
        offer,
        maxCents:
          options['max-cents'] === undefined
            ? undefined
            : Number(options['max-cents']),
      })
    );
  }
  if (command === 'account-stop') {
    return account.stop();
  }
  return account.checkout(Number(options.cents), options['request-id']);
}

async function runConfigured(command, options, input, { env, fetcher, run }) {
  if (command === 'render') {
    return renderInfrastructure(input, options.directory ?? '.');
  }
  if (command === 'capacity') {
    return capacityPlan(input, options.shared?.split(','));
  }
  if (command === 'deploy') {
    return deploy(input, {
      directory: options.directory,
      inventory: options.inventory && (await readData(options.inventory)),
      apply: options['apply-infra'] ?? false,
      env,
      fetcher,
      run,
    });
  }
  if (command === 'reset-cluster') {
    requireValue(
      options.inventory,
      'Pass --inventory for the cluster to reset'
    );
    return resetCluster(input, {
      inventory: await readData(options.inventory),
      run,
      env,
    });
  }
  if (command === 'proposal') {
    return propose(input, { base: options.base, branch: options.branch, run });
  }
  if (command === 'serve') {
    const { serve } = await import('./control/server.js');
    const server = await serve(input, { env });
    return `Hive Runners listening on port ${server.address().port}`;
  }
  const name = match(options.name, slug, 'provider name');
  requireValue(Object.hasOwn(input.providers, name), 'Provider not configured');
  return providerClient(input.providers[name], { env, fetcher }).list();
}

async function localProbe(options, dependencies) {
  const { hostSample, probeDockerContext } =
    await import('./local/telemetry.js');
  if (options['docker-context'] && !options.storage) {
    const { runProcess } = await import('./process.js');
    return probeDockerContext(
      options['docker-context'],
      options['monitor-image'],
      dependencies.run ?? runProcess,
      dependencies
    );
  }
  requireValue(
    options.storage && !options['monitor-image'] && !options['docker-context'],
    'Pass --storage DIR or --docker-context NAME --monitor-image IMAGE'
  );
  return hostSample({ 'fs-build': options.storage });
}

async function localCommand(command, options, dependencies) {
  if (command === 'local-probe') {
    return localProbe(options, dependencies);
  }
  const { localStatus, startLocal } = await import('./local/controller.js');
  const path = options.state ?? 'hive-local-state';
  if (command === 'local-metrics') {
    const { localMetrics } = await import('./local/pooled.js');
    return localMetrics(await localStatus(path));
  }
  if (command !== 'local-start') {
    const mode = {
      'local-drain': 'draining',
      'local-resume': 'running',
      'local-stop': 'stopped',
    }[command];
    return localStatus(path, mode);
  }
  const input = await readData(options.config ?? 'hive-local.json');
  const signal = new AbortController();
  const stop = () => signal.abort();
  const signals =
    process.platform === 'win32'
      ? ['SIGINT', 'SIGBREAK']
      : ['SIGINT', 'SIGTERM'];
  for (const name of signals) {
    process.on(name, stop);
  }
  try {
    const result = await startLocal(input, path, {
      ...dependencies,
      once: options.once,
      report: options.once ? undefined : dependencies.report,
      signal: signal.signal,
    });
    requireValue(
      !options.once || Object.keys(result.errors).length === 0,
      JSON.stringify(result)
    );
    return result;
  } finally {
    for (const name of signals) {
      process.off(name, stop);
    }
  }
}

async function dispatch(command, options, dependencies) {
  if (command === 'retry-jobs') {
    match(options.platform ?? 'github', /^(github|gitlab)$/, 'retry platform');
    if (options.platform === 'gitlab') {
      const { retryGitlabJobs } = await import('./gitlab-retry.js');
      return retryGitlabJobs(
        {
          scope: options.scope,
          pipeline: options.workflow,
          origin: options.origin,
          directory: options['evidence-dir'],
        },
        dependencies
      );
    }
    const { retryJobs } = await import('./retry-jobs.js');
    return retryJobs(
      {
        scope: options.scope,
        workflow: options.workflow,
        directory: options['evidence-dir'],
      },
      dependencies
    );
  }
  if (command.startsWith('local-')) {
    return localCommand(command, options, dependencies);
  }
  if (command === 'docs') {
    if (!options.output) {
      return cliReference();
    }
    await writeFile(options.output, cliReference());
    return;
  }
  if (command === 'migrate-state') {
    requireValue(options.from && options.state, 'Pass --from and --state');
    const { migrateState } = await import('./control/migrate.js');
    return migrateState(options.from, options.state);
  }
  const target = options.config ?? 'hive-runners.lino';
  if (command === 'init') {
    const example = await readFile(
      new URL('./assets/config.example.lino', import.meta.url),
      'utf8'
    );
    const contents =
      extname(target).toLowerCase() === '.json'
        ? `${JSON.stringify(parseNotation(example), null, 2)}\n`
        : example;
    await writeFile(target, contents, { flag: 'wx', mode: 0o600 });
    return target;
  }
  if (command.startsWith('github-')) {
    return githubCommand(command, options, dependencies);
  }
  if (command.startsWith('gitlab-')) {
    return gitlabCommand(command, options, dependencies);
  }
  if (command.startsWith('account-')) {
    return accountCommand(command, options, dependencies);
  }
  const input = await loadConfig(target).catch((error) => {
    if (error.code === 'ENOENT' && !options.config) {
      return loadConfig('hive-runners.json');
    }
    throw error;
  });
  return runConfigured(command, options, input, dependencies);
}

export async function runHiveCli(
  argv,
  {
    env = process.env,
    fetcher,
    run,
    stdout = console.log,
    stderr = console.error,
  } = {}
) {
  const [command, ...args] = argv;
  try {
    if (!command || command === '--help' || command === '-h') {
      stdout(help());
      return 0;
    }
    if (command === '--version') {
      stdout(
        JSON.parse(
          await readFile(new URL('../package.json', import.meta.url), 'utf8')
        ).version
      );
      return 0;
    }
    requireValue(
      Object.hasOwn(commands, command),
      `Unknown command ${command}`
    );
    const { values: options } = parseArgs({
      args,
      options: { ...optionsByCommand[command], json: { type: 'boolean' } },
    });
    const result = await dispatch(command, options, {
      env,
      fetcher,
      run,
      report: (value) => stderr(JSON.stringify(value)),
    });
    if (result === undefined) {
      return 0;
    }
    stdout(
      typeof result === 'string'
        ? result
        : options.json
          ? JSON.stringify(result, null, 2)
          : formatNotation(result).trimEnd()
    );
    return 0;
  } catch (error) {
    stderr(error.message);
    return 1;
  }
}
