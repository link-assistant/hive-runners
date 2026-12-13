import { requireValue } from './validation.js';

const nodeName = /^[a-z][a-z0-9-]{0,61}$/;
export const k3sVersion = /^v[0-9]+\.[0-9]+\.[0-9]+\+k3s[0-9]+$/;

function names(value, label) {
  const list = value === undefined ? [] : [value].flat();
  requireValue(
    list.every((name) => typeof name === 'string' && nodeName.test(name)),
    `Invalid ${label}`
  );
  return list;
}

/**
 * The optional top-level `(cluster ...)` section. Without it every machine
 * runs its own Minikube profile. `(kind k3s)` forms one cluster from a server
 * and agents named in the inventory, so one scale set spans all nodes.
 */
export function clusterConfig(input) {
  if (input === undefined) {
    return { kind: 'minikube', nodes: 1 };
  }
  requireValue(
    input && typeof input === 'object' && !Array.isArray(input),
    'cluster must be an object'
  );
  requireValue(
    ['minikube', 'k3s'].includes(input.kind),
    'Cluster kind must be minikube or k3s'
  );
  if (input.kind === 'minikube') {
    requireValue(
      Object.keys(input).length === 1,
      'A Minikube cluster takes no further settings'
    );
    return { kind: 'minikube', nodes: 1 };
  }
  const [server, ...extra] = names(input.server, 'k3s server name');
  requireValue(
    server && extra.length === 0,
    'A k3s cluster needs exactly one server'
  );
  const agents = names(input.agents, 'k3s agent names');
  requireValue(
    new Set([server, ...agents]).size === agents.length + 1,
    'k3s node names must be distinct'
  );
  const scheduler = input.scheduler ?? 'default';
  requireValue(
    ['default', 'mostAllocated'].includes(scheduler),
    'The k3s scheduler must be default or mostAllocated'
  );
  const version = input.version;
  requireValue(
    version === undefined ||
      (typeof version === 'string' && k3sVersion.test(version)),
    'Pin k3s versions like v1.33.6+k3s1'
  );
  const sha256 = input.sha256;
  requireValue(
    (version === undefined) === (sha256 === undefined) &&
      (sha256 === undefined ||
        (Object.keys(sha256).length > 0 &&
          Object.entries(sha256).every(
            ([arch, sum]) =>
              ['amd64', 'arm64'].includes(arch) && /^[0-9a-f]{64}$/.test(sum)
          ))),
    'A custom k3s version needs the SHA-256 of its binary per architecture'
  );
  return {
    kind: 'k3s',
    server,
    agents,
    nodes: agents.length + 1,
    scheduler,
    ...(version ? { version, sha256: { ...sha256 } } : {}),
  };
}

export function clusterNodes(cluster) {
  return cluster.kind === 'k3s' ? [cluster.server, ...cluster.agents] : [];
}
