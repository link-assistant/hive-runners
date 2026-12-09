// Prints the controller report for one pooled admission tick, with fake
// runtime and provider dependencies, to debug fail-closed admission.
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import { startLocal } from '../src/local/controller.js';

const resolved = (value) => () => Promise.resolve(value);
const directory = await mkdtemp(join(tmpdir(), 'hive-pooled-dbg-'));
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
const probe = (resource) => ({
  '61.8%': 'enqueue',
  source: ['command', '/probe', resource],
});
config.admission = {
  mode: 'pooled',
  ram: probe('ram'),
  cpu: probe('cpu'),
  disk: probe('disk'),
};
const sample = (id) => ({
  identity: config.scopes[id].identity,
  observedAt: 1000000,
  resources: Object.fromEntries(
    Object.entries(config.scopes[id].resources).map(([key, identity]) => [
      key,
      { identity, total: 10000, available: 10000 },
    ])
  ),
});
console.log(
  await startLocal(config, join(directory, 'state'), {
    once: true,
    now: () => 1000000,
    env: {},
    run: resolved('{"used":0,"total":1000}'),
    monitor: () => Promise.resolve(sample('workstation')),
    backendFactory: () => ({
      inspect: resolved({}),
      ready: resolved(),
      sample: () => Promise.resolve(sample('engine')),
      list: resolved([]),
      launch: resolved(),
      remove: resolved(),
    }),
    // Without apiUsage the default githubApi rule fails closed.
    providerFactory: resolved({
      queued: resolved([{ id: 'a', labels: [] }]),
      register: resolved('ticket'),
      cleanup: resolved(),
    }),
  })
);
