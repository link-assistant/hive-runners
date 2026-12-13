import { strict as assert } from 'node:assert';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { arcValues, scaleSets } from '../../src/arc.js';
import { priorityClasses } from '../../src/classes.js';
import { validateConfig } from '../../src/config.js';

export async function verifyClasses(directory, kubectl, image) {
  const { items } = JSON.parse(await kubectl(['get', 'nodes', '-o', 'json']));
  const [server, ...agents] = items.map(({ metadata }) => metadata.name);
  const {
    pools: { ci: pool },
  } = validateConfig({
    version: 1,
    cluster: { kind: 'k3s', server, agents },
    pools: {
      ci: {
        scope: 'fixtures/private-ci',
        classes: {
          light: { cpuMillis: 100, memoryMiB: 256, priority: 10 },
          heavy: { cpuMillis: 200, memoryMiB: 512, priority: 100 },
        },
      },
    },
  });
  const [light, heavy] = scaleSets(pool);
  const namespace = 'hive-class-smoke';
  const ns = (args) => kubectl(['--namespace', namespace, ...args]);
  const create = async (...resources) => {
    const file = join(directory, 'classes.json');
    await writeFile(
      file,
      JSON.stringify({ apiVersion: 'v1', kind: 'List', items: resources })
    );
    await ns(['create', '-f', file]);
  };
  const pod = (name, runnerClass, node) => {
    const { metadata, spec } = arcValues(
      pool,
      undefined,
      false,
      runnerClass
    ).template;
    return {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { ...metadata, name },
      spec: {
        ...spec,
        ...(node ? { nodeSelector: { 'kubernetes.io/hostname': node } } : {}),
        restartPolicy: 'Never',
        containers: spec.containers.map((container) => ({
          ...container,
          image,
          imagePullPolicy: 'Never',
          command: ['/bin/sleep', '180'],
          ports: [{ containerPort: 49152, hostPort: 49152 }],
        })),
      },
    };
  };
  const wait = (condition, ...names) =>
    ns([
      'wait',
      `--for=condition=${condition}`,
      ...names.map((name) => `pod/${name}`),
      '--timeout=45s',
    ]);
  const get = async (name) =>
    JSON.parse(await ns(['get', 'pod', name, '-o', 'json']));
  const remove = (...names) =>
    ns(['delete', 'pod', ...names, '--grace-period=1', '--timeout=20s']);

  await kubectl(['create', 'namespace', namespace]);
  await create(...priorityClasses(pool));
  const names = items.map((_, index) => `spread-${index}`);
  await create(...names.map((name) => pod(name, light)));
  await wait('Ready', ...names);
  const placed = await Promise.all(names.map(get));
  assert.deepEqual(
    new Set(placed.map(({ spec }) => spec.nodeName)),
    new Set([server, ...agents])
  );
  await remove(...names);

  await create(pod('running', light, server));
  await wait('Ready', 'running');
  const before = await get('running');
  await create(
    pod('queued-light', light, server),
    pod('queued-heavy', heavy, server)
  );
  await wait('PodScheduled=false', 'queued-light', 'queued-heavy');
  const blocked = await get('running');
  assert.equal(blocked.metadata.uid, before.metadata.uid);
  assert.equal(blocked.status.phase, 'Running');
  assert.equal(blocked.metadata.deletionTimestamp, undefined);

  await remove('running');
  await wait('Ready', 'queued-heavy');
  assert.equal((await get('queued-light')).spec.nodeName, undefined);
  await remove('queued-heavy');
  await wait('Ready', 'queued-light');
  console.log(
    'ARC runner templates placed across three k3s nodes and scheduled heavy before light without preemption'
  );
}
