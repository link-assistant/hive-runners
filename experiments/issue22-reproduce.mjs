// Run against this tree or a disposable extracted baseline to compare behavior.
import { strict as assert } from 'node:assert';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = resolve(process.argv[2] ?? '.');
const { validateConfig } = await import(
  pathToFileURL(join(root, 'src/config.js'))
);
const { sameLabels } = await import(pathToFileURL(join(root, 'src/labels.js')));
const pool = { platform: 'gitlab', scope: 'team/project', gitlabRunnerId: 42 };
const cluster = { kind: 'k3s', server: 'one' };
const cases = {
  k3s: { version: 1, cluster, pools: { ci: pool } },
  classes: {
    version: 1,
    pools: {
      ci: {
        ...pool,
        classes: {
          light: {
            cpuMillis: 500,
            memoryMiB: 512,
            gitlabRunnerId: 43,
            credentialsEnv: 'LIGHT',
          },
        },
      },
    },
  },
  hostDocker: {
    version: 1,
    cluster,
    pools: { ci: { ...pool, containerMode: 'hostDocker' } },
  },
  persistent: {
    version: 1,
    persistentPools: {
      ci: {
        ...pool,
        kind: 'persistent',
        version: '18.6.1',
        sha256: 'a'.repeat(64),
        count: 2,
      },
    },
  },
};
let failures = 0;
for (const [name, config] of Object.entries(cases)) {
  try {
    validateConfig(config);
    console.log(`${name}: accepted`);
  } catch (error) {
    failures++;
    console.log(`${name}: refused (${error.message})`);
  }
}
try {
  assert.equal(
    sameLabels(['Build'], ['build'], { caseSensitive: true }),
    false
  );
  console.log('GitLab exact tags: correct');
} catch {
  failures++;
  console.log('GitLab exact tags: incorrectly case folded');
}
assert.equal(failures, 0, `${failures} missing GitLab contracts`);
