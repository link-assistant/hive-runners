import { URL } from 'node:url';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { arcScaleSets, runnerHost } from './arc.js';
import { clusterNodes } from './cluster.js';
import { k3sCluster } from './k3s.js';
import { gitlabValues, gitlabReleases } from './gitlab.js';
import {
  hardware,
  integer,
  match,
  projectPool,
  requireValue,
  validateConfig,
  validateSharedHost,
} from './config.js';
import { formatNotation } from './notation.js';
import { budgetHost, persistentHost } from './persistent.js';
import { runProcess } from './process.js';
import { sizing } from './resources.js';

const credentials = {
  contabo: {
    oauth2_client_id: 'CLIENT_ID',
    oauth2_client_secret: 'CLIENT_SECRET',
    oauth2_user: 'USERNAME',
    oauth2_pass: 'PASSWORD',
  },
  hetzner: { token: 'TOKEN' },
};

export function machineName(prefix, pool, slot) {
  return `${prefix}-${pool}-${slot}`;
}

export function capacityPlan(input, names) {
  const { pools, persistentPools = {} } = validateConfig(input);
  if (names) {
    requireValue(
      names.length > 0 &&
        new Set(names).size === names.length &&
        names.every((name) => Object.hasOwn(pools, name)),
      'Select distinct configured pools for a shared host'
    );
    const selected = names.map((name) => pools[name]);
    const plan = sizing(selected);
    validateSharedHost(selected, plan.minimum);
    return plan;
  }
  return {
    ...Object.fromEntries(
      Object.entries(pools).map(([name, pool]) => [
        name,
        {
          job: pool.job,
          runnersPerMachine: pool.capacity,
          ...sizing([pool]),
          ...(pool.classes ? { classes: classPlan(pool) } : {}),
        },
      ])
    ),
    ...Object.fromEntries(
      Object.entries(persistentPools).map(([name, pool]) => [
        name,
        { runnersPerMachine: pool.count, kind: pool.kind },
      ])
    ),
  };
}

/** Per-class runner limits; `autoMax` is what the node allocatable fits. */
function classPlan(pool) {
  return Object.fromEntries(
    Object.entries(pool.classes).map(([name, runnerClass]) => [
      name,
      {
        scaleSet: runnerClass.scaleSet,
        labels: runnerClass.labels,
        request: {
          cpuMillis: runnerClass.cpuMillis,
          memoryMiB: runnerClass.memoryMiB,
          diskMiB: runnerClass.diskMiB,
        },
        cpuLimit: runnerClass.cpuLimit ?? null,
        min: runnerClass.min,
        max: runnerClass.max,
        autoMax: runnerClass.autoMax,
        priority: runnerClass.priority ?? 0,
      },
    ])
  );
}

function terraformServer(config, name, key) {
  if (config.type === 'hetzner') {
    return [
      'hcloud_server',
      {
        name,
        location: config.region,
        server_type: config.product,
        image: config.image,
        ssh_keys: config.sshKeys,
        labels: { 'managed-by': 'terraform' },
        provider: `hcloud.${key}`,
      },
      'ipv4_address',
    ];
  }
  return [
    'contabo_instance',
    {
      display_name: name,
      region: config.region,
      product_id: config.product,
      image_id: config.image,
      ssh_keys: config.sshKeys.map(Number),
      period: 1,
      provider: `contabo.${key}`,
    },
    'ip_config[0].v4[0].ip',
  ];
}

const source = {
  hcloud: { source: 'hetznercloud/hcloud', version: '~> 1.60' },
  contabo: { source: 'contabo/contabo', version: '~> 0.1' },
};

function format(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function terraformPlan(input) {
  const config = validateConfig(input);
  const required = {};
  const provider = {};
  const variable = {};
  const resource = {};
  const inventory = {};
  for (const [key, pool] of Object.entries(config.pools)) {
    const cloud = pool.provider && config.providers[pool.provider];
    if (!cloud || pool.terraformMachines === 0) {
      continue;
    }
    const type = cloud.type === 'hetzner' ? 'hcloud' : cloud.type;
    const alias = pool.provider;
    required[type] = source[type];
    provider[type] ??= [];
    const settings = { alias };
    for (const [attribute, suffix] of Object.entries(credentials[cloud.type])) {
      const name = `${cloud.tokenPrefix}_${suffix}`;
      variable[name] = { type: 'string', sensitive: true };
      settings[attribute] = `\${var.${name}}`;
    }
    if (provider[type].every((entry) => entry.alias !== alias)) {
      provider[type].push(settings);
    }
    for (let index = 1; index <= pool.terraformMachines; index++) {
      const name = machineName(config.prefix, key, `tf${index}`);
      const [resourceType, options, ip] = terraformServer(cloud, name, alias);
      resource[resourceType] ??= {};
      resource[resourceType][name] = options;
      inventory[name] = {
        pool: key,
        ip: `\${${resourceType}.${name}.${ip}}`,
      };
    }
  }
  return {
    terraform: { required_version: '>= 1.6', required_providers: required },
    ...(Object.keys(provider).length ? { provider, variable, resource } : {}),
    output: {
      hive_inventory: {
        value: Object.keys(inventory).length ? inventory : '${tomap({})}',
      },
    },
  };
}

async function ensureDirectory(target) {
  await mkdir(target, { recursive: true });
  requireValue(
    (await realpath(target)) === target,
    `Directory uses a symlink: ${target}`
  );
}

async function writeManaged(path, content) {
  const current = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return null;
  });
  requireValue(
    !current || (current.isFile() && current.nlink === 1),
    `Unsafe generated file: ${path}`
  );
  await writeFile(path, content, { flag: current ? 'w' : 'wx' });
}

export async function renderInfrastructure(input, directory) {
  const config = validateConfig(input);
  await mkdir(directory, { recursive: true });
  const target = await realpath(directory);
  const managed = join(target, 'hive-managed');
  await ensureDirectory(managed);
  const hosts = Object.fromEntries(
    Object.keys({ ...config.pools, ...config.persistentPools }).map(
      (pool, index) => [
        `example-${pool}`,
        { pool, ip: `runner-${index + 1}.example.com`, user: 'root' },
      ]
    )
  );
  const files = {
    'fleet.tf.json': format(terraformPlan(config)),
    'config.lino': formatNotation(config),
    'inventory.example.lino': formatNotation(hosts),
    ...Object.fromEntries(
      await Promise.all(
        [
          'arc.yml',
          'gitlab.yml',
          'gitlab-release.yml',
          'gitlab-retire.yml',
          'versions.yml',
          'bootstrap.yml',
          'inspect.yml',
          'runner-network.yml',
          'kubernetes-jobs.yml',
          'pool-policy.yml',
          'retired-scale-sets.j2',
          'k3s.yml',
          'host-budget.yml',
          'host-budget.py',
          'host-operations.yml',
          'host-operations.py',
          'gitlab-operations.py',
          'host-docker.sh',
          'persistent.yml',
          'persistent.py',
          'gitlab-persistent.yml',
          'gitlab-persistent.py',
        ].map(async (name) => [
          name,
          await readFile(
            new URL(`./assets/ansible/${name}`, import.meta.url),
            'utf8'
          ),
        ])
      )
    ),
    'arc-values.json': format(
      Object.fromEntries(
        Object.entries(config.pools)
          .filter(([, pool]) => pool.platform === 'github')
          .map(([key, pool]) => [
            key,
            Object.fromEntries(
              arcScaleSets(
                { ...pool, cgroupParent: config.hostBudget?.slice },
                undefined,
                false,
                {
                  nodes: clusterNodes(config.cluster ?? { kind: 'minikube' }),
                }
              ).map(({ release, values }) => [release, values])
            ),
          ])
      )
    ),
    'gitlab-values.json': format(
      Object.fromEntries(
        Object.entries(config.pools)
          .filter(([, pool]) => pool.platform === 'gitlab')
          .map(([key, pool]) => [
            key,
            pool.classes ||
            pool.hostLabel ||
            pool.containerMode === 'hostDocker'
              ? Object.fromEntries(
                  gitlabReleases({
                    ...pool,
                    cgroupParent: config.hostBudget?.slice,
                  }).map(({ name, values }) => [name, values])
                )
              : gitlabValues({
                  ...pool,
                  cgroupParent: config.hostBudget?.slice,
                }),
          ])
      )
    ),
    '.gitignore':
      '.terraform/\n*.tfstate\n*.tfstate.*\n*.tfplan\n*.tfvars\ncrash.log\n',
  };
  for (const [name, content] of Object.entries(files)) {
    await writeManaged(join(managed, name), content);
  }
  return Object.keys(files).map((name) => join(managed, name));
}

async function terraformInventory(config, { directory, env, run }) {
  await renderInfrastructure(config, directory);
  const plan = terraformPlan(config);
  const terraformEnv = { ...env, TF_IN_AUTOMATION: '1' };
  for (const name of Object.keys(plan.variable ?? {})) {
    if (Object.hasOwn(env, name)) {
      terraformEnv[`TF_VAR_${name}`] = env[name];
    }
  }
  const cwd = join(resolve(directory), 'hive-managed');
  await run('terraform', ['init', '-input=false'], {
    cwd,
    env: terraformEnv,
  });
  await run('terraform', ['apply', '-input=false', '-auto-approve'], {
    cwd,
    env: terraformEnv,
  });
  return JSON.parse(
    await run('terraform', ['output', '-json', 'hive_inventory'], {
      cwd,
      env: terraformEnv,
    })
  );
}

export async function deploy(
  input,
  {
    directory = '.',
    inventory,
    apply = false,
    env = process.env,
    fetcher,
    run = runProcess,
    host,
    cluster,
    applyBudget = budgetHost({ env, run }),
    applyPersistent = persistentHost({ env, run, fetcher }),
  } = {}
) {
  const config = validateConfig(input);
  requireValue(
    Boolean(inventory) !== apply,
    'Provide an inventory or explicitly apply Terraform'
  );
  const machines = apply
    ? await terraformInventory(config, { directory, env, run })
    : inventory;
  const applyHost = host ?? runnerHost({ env, run, fetcher });
  const targets = inventoryEntries(config, machines);
  const [staticEntries, fleetEntries] = targets.reduce(
    ([fixed, fleet], entry) => {
      (Object.hasOwn(config.persistentPools ?? {}, entry[1].pool)
        ? fixed
        : fleet
      ).push(entry);
      return [fixed, fleet];
    },
    [[], []]
  );
  const prepareBudget = async () => {
    if (!config.hostBudget) {
      return;
    }
    for (const entries of Map.groupBy(targets, ([, metadata]) =>
      metadata.ip.toLowerCase()
    ).values()) {
      const [[machine, first]] = entries;
      const pools = entries.map(
        ([, { pool }]) => config.pools[pool] ?? config.persistentPools[pool]
      );
      await applyBudget(config.hostBudget, machine, first, {
        runners: pools.reduce((count, pool) => count + (pool.count ?? 0), 0),
      });
    }
  };
  for (const entries of Map.groupBy(targets, ([, metadata]) =>
    metadata.ip.toLowerCase()
  ).values()) {
    const [, first] = entries[0];
    requireValue(
      entries.every(
        ([, metadata]) =>
          metadata.knownHosts === first.knownHosts &&
          metadata.user === first.user
      ),
      'Shared inventory entries require identical SSH trust'
    );
  }
  if (config.cluster) {
    await deployCluster(config, Object.fromEntries(fleetEntries), {
      applyHost,
      buildCluster: cluster ?? k3sCluster({ env, run }),
      prepareBudget,
    });
  } else {
    await prepareBudget();
    await deployFleet(config, fleetEntries, applyHost);
  }
  for (const [machine, { pool: name, ...metadata }] of staticEntries) {
    await applyPersistent(config.persistentPools[name], {
      ...metadata,
      name,
      machine,
      prefix: config.prefix,
      budget: config.hostBudget,
    });
  }
  return targets.length;
}

function inventoryEntries(config, machines) {
  const targets = Object.entries(machines ?? {});
  requireValue(targets.length > 0, 'Inventory is empty');
  for (const [machine, metadata] of targets) {
    match(machine, /^[a-z][a-z0-9-]{0,61}$/, 'machine name');
    requireValue(
      typeof metadata?.ip === 'string' &&
        (isIP(metadata.ip) ||
          /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(metadata.ip)),
      `Invalid SSH host for ${machine}`
    );
    requireValue(
      !metadata.knownHosts || typeof metadata.knownHosts === 'string',
      'Invalid SSH known-hosts data'
    );
    requireValue(
      !metadata.user || /^[a-z_][a-z0-9_-]{0,31}$/.test(metadata.user),
      'Invalid SSH user'
    );
    requireValue(
      Object.hasOwn(config.pools, metadata.pool) ||
        Object.hasOwn(config.persistentPools ?? {}, metadata.pool),
      `Unknown pool for machine ${machine}`
    );
  }
  return targets;
}

async function deployFleet(config, entries, applyHost) {
  const paid = new Set(Object.values(config.accounts).map(({ pool }) => pool));
  const counts = new Map();
  const targets = entries.map(([machine, metadata]) => {
    const { pool: name, ip, user, knownHosts } = metadata;
    const pool = config.pools[name];
    requireValue(
      !paid.has(name),
      'Deploy paid pools through the control plane'
    );
    counts.set(name, (counts.get(name) ?? 0) + 1);
    integer(counts.get(name), 1, pool.maxMachines, 'machines per pool');
    return {
      pool,
      machine,
      ip,
      user,
      knownHosts,
      hardware: metadata.hardware
        ? hardware(metadata.hardware, 'inventory host hardware')
        : undefined,
      group:
        pool.platform === 'github' && !projectPool(pool) ? machine : undefined,
    };
  });
  const combined = new Map();
  for (const [ip, entries] of Map.groupBy(targets, ({ ip }) =>
    ip.toLowerCase()
  )) {
    const supply = entries[0].hardware;
    const spare = Object.values(config.pools).filter(
      ({ spareHost }) => spareHost?.ip === ip
    );
    requireValue(
      entries.every(
        (entry) =>
          JSON.stringify(entry.hardware) === JSON.stringify(supply) &&
          entry.user === entries[0].user &&
          entry.knownHosts === entries[0].knownHosts
      ),
      'Shared inventory entries require identical hardware and SSH trust'
    );
    requireValue(
      spare.every(
        ({ spareHost }) =>
          JSON.stringify(spareHost.hardware) === JSON.stringify(supply)
      ),
      'Inventory and spare host allocations must use identical hardware'
    );
    combined.set(
      ip,
      validateSharedHost([...entries.map(({ pool }) => pool), ...spare], supply)
    );
  }
  for (const { pool, ...machine } of targets) {
    machine.minimum = combined.get(machine.ip.toLowerCase());
    await applyHost(pool, machine);
  }
}

/**
 * Build the k3s cluster over every inventory node, then install ARC once on
 * the server; its scale sets schedule runner pods across all nodes.
 */
function clusterInventory(config, machines) {
  const [name, pool] = Object.entries(config.pools)[0];
  const nodes = clusterNodes(config.cluster);
  const entries = Object.entries(machines);
  requireValue(
    entries.length === nodes.length &&
      entries.every(
        ([machine, metadata]) =>
          nodes.includes(machine) && metadata.pool === name
      ),
    `The inventory must list exactly the k3s nodes ${nodes.join(', ')} for pool ${name}`
  );
  requireValue(
    new Set(entries.map(([, { ip }]) => ip.toLowerCase())).size ===
      nodes.length,
    'k3s nodes must use distinct inventory addresses'
  );
  return { pool, nodes };
}

export async function resetCluster(input, { inventory, run, env }) {
  const config = validateConfig(input);
  requireValue(
    config.cluster?.kind === 'k3s',
    'Reset requires a k3s cluster configuration'
  );
  const machines = Object.fromEntries(
    inventoryEntries(config, inventory).filter(([, { pool }]) =>
      Object.hasOwn(config.pools, pool)
    )
  );
  const { pool } = clusterInventory(config, machines);
  return await k3sCluster({ run, env })(
    config.cluster,
    pool,
    machines,
    'reset'
  );
}

async function deployCluster(
  config,
  machines,
  { applyHost, buildCluster, prepareBudget }
) {
  const { pool, nodes } = clusterInventory(config, machines);
  const runnerPool = config.hostBudget
    ? { ...pool, cgroupParent: config.hostBudget.slice }
    : pool;
  await buildCluster(config.cluster, runnerPool, machines);
  await prepareBudget();
  const server = machines[config.cluster.server];
  await applyHost(runnerPool, {
    ip: server.ip,
    user: server.user,
    knownHosts: server.knownHosts,
    machine: config.cluster.server,
    nodes,
    group:
      pool.platform === 'github' && !projectPool(pool)
        ? config.cluster.server
        : undefined,
  });
  return nodes.length;
}
