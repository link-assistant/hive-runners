// Render the pinned upstream chart and parse native TOML without a cluster.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAllDocuments } from 'yaml';
import { loadConfig, validateConfig } from '../src/config.js';
import { gitlabReleases } from '../src/gitlab.js';

const [helm, chart] = process.argv.slice(2);
assert.ok(
  helm && chart,
  'Usage: node experiments/issue22-render.mjs HELM CHART'
);
const classConfig = await loadConfig(
  'examples/hive-runners/gitlab-classes.lino'
);
const classes = classConfig.pools.ci;
const plain = validateConfig({
  version: 1,
  pools: {
    ci: { platform: 'gitlab', scope: 'team/project', gitlabRunnerId: 42 },
  },
}).pools.ci;
const cases = [
  plain,
  validateConfig({
    version: 1,
    pools: { ci: { ...plain, containerMode: 'process' } },
  }).pools.ci,
  classes,
  { ...classes, packing: 'spread' },
  {
    ...validateConfig({
      ...classConfig,
      pools: { ci: { ...classes, containerMode: 'hostDocker' } },
    }).pools.ci,
    cgroupParent: 'system-ci.slice',
  },
];
const directory = await mkdtemp(join(tmpdir(), 'issue22-chart-'));
try {
  let count = 0;
  for (const pool of cases) {
    for (const release of gitlabReleases(pool)) {
      const path = join(directory, `${count++}.json`);
      await writeFile(path, JSON.stringify(release.values));
      await writeFile(`${path}.toml`, release.values.runners.config);
      const rendered = execFileSync(
        helm,
        [
          'template',
          release.name,
          chart,
          '--namespace=hive-runners',
          '-f',
          path,
        ],
        { encoding: 'utf8' }
      );
      const resources = parseAllDocuments(rendered).map((doc) => doc.toJS());
      const deployment = resources.find(
        (resource) => resource.kind === 'Deployment'
      );
      assert.equal(deployment.metadata.name, release.name);
      const pod = deployment.spec.template.spec;
      assert.equal(pod.terminationGracePeriodSeconds, 86400);
      assert.match(
        pod.containers[0].lifecycle.preStop.exec.command.join(' '),
        /QUIT/
      );
      if (pool.containerMode === 'hostDocker') {
        assert.ok(pod.nodeSelector['kubernetes.io/hostname']);
        assert.ok(
          pod.volumes.some(
            (volume) => volume.hostPath?.path === '/var/run/docker.sock'
          )
        );
        assert.ok(
          pod.securityContext.supplementalGroups.includes(pool.dockerGid)
        );
      }
    }
  }
  execFileSync('/usr/bin/python3', [
    '-c',
    `
import pathlib, sys, tomllib
for path in pathlib.Path(sys.argv[1]).glob('*.toml'):
    with path.open('rb') as stream: config = tomllib.load(stream)
    runner = config['runners'][0]
    assert runner['request_concurrency'] >= 1
    for patch in runner['kubernetes']['pod_spec']:
        assert patch['patch']
`,
    directory,
  ]);
  console.log(
    `Rendered ${count} pinned official chart releases; all native TOML parsed.`
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
