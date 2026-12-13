import { fileURLToPath, URL } from 'node:url';
import { hostWorkRoot } from './arc.js';
import { schedulerConfiguration } from './classes.js';
import { clusterNodes } from './cluster.js';
import { match, requireValue } from './config.js';
import { runPlaybook } from './playbook.js';
import { runProcess } from './process.js';
import { sizing } from './resources.js';

export const k3sPlaybook = fileURLToPath(
  new URL('./assets/ansible/k3s.yml', import.meta.url)
);

/** Playbook variables for building the k3s cluster that serves `pool`. */
export function k3sVariables(cluster, pool) {
  return {
    hive_container_mode: pool.containerMode ?? 'process',
    ...(pool.containerMode === 'hostDocker'
      ? {
          hive_docker_gid: pool.dockerGid,
          hive_work_root: hostWorkRoot,
          hive_operations_budget: pool.cgroupParent ?? '',
        }
      : {}),
    hive_minimum: sizing([pool]).minimum,
    ...(cluster.version
      ? { hive_k3s_version: cluster.version, hive_k3s_sha: cluster.sha256 }
      : {}),
    ...(cluster.scheduler === 'mostAllocated'
      ? { hive_scheduler_config: schedulerConfiguration() }
      : {}),
  };
}

/** Ansible inventory with the `server` and `agents` groups k3s.yml expects. */
export function k3sInventory(cluster, machines) {
  const host = (name) => {
    const machine = machines[name];
    requireValue(machine, `Inventory lacks k3s node ${name}`);
    return {
      ansible_host: machine.ip,
      ansible_user: match(
        machine.user ?? 'root',
        /^[a-z_][a-z0-9_-]{0,31}$/,
        'SSH user'
      ),
    };
  };
  return {
    all: {
      children: {
        server: { hosts: { [cluster.server]: host(cluster.server) } },
        agents: {
          hosts: Object.fromEntries(
            cluster.agents.map((name) => [name, host(name)])
          ),
        },
      },
    },
  };
}

/**
 * Build (`deploy`) or remove (`reset`) the k3s cluster. Every node must be in
 * the inventory; the playbook converges, so a second run changes nothing.
 */
export function k3sCluster({ run = runProcess, env = process.env } = {}) {
  return async (cluster, pool, machines, operation = 'deploy') => {
    requireValue(
      ['deploy', 'reset'].includes(operation),
      'Invalid k3s operation'
    );
    const knownHosts = clusterNodes(cluster)
      .map((name) => machines[name]?.knownHosts)
      .filter(Boolean)
      .join('\n');
    await runPlaybook({
      run,
      env,
      path: k3sPlaybook,
      tags: operation,
      inventory: k3sInventory(cluster, machines),
      knownHosts: knownHosts || undefined,
      variables: k3sVariables(cluster, pool),
    });
    return clusterNodes(cluster).length;
  };
}
