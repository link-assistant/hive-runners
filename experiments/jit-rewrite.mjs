// Run the hostDocker entrypoint against a fake runner home to check the
// JIT work-folder rewrite end to end: node experiments/jit-rewrite.mjs
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateConfig } from '../src/config.js';
import { arcValues } from '../src/arc.js';

const pool = validateConfig({
  version: 1,
  cluster: { kind: 'k3s', server: 'node-1', agents: ['node-2', 'node-3'] },
  pools: { ci: { scope: 'org/repo', containerMode: 'hostDocker' } },
}).pools.ci;
const [container] = arcValues(pool).template.spec.containers;
const root = mkdtempSync(join(tmpdir(), 'hive-jit-'));
mkdirSync(join(root, 'externals/node20/bin'), { recursive: true });
symlinkSync(process.execPath, join(root, 'externals/node20/bin/node'));
writeFileSync(
  join(root, 'run.sh'),
  'printf %s "$ACTIONS_RUNNER_INPUT_JITCONFIG"'
);
const runner = { agentId: 7, workFolder: '_work' };
const jit = Buffer.from(
  JSON.stringify({
    '.runner': Buffer.from(JSON.stringify(runner)).toString('base64'),
    '.credentials': 'e30=',
  })
).toString('base64');
const script = container.command[2].replaceAll('/home/runner', root);
const env = Object.fromEntries(
  container.env
    .filter(({ value }) => value)
    .map(({ name, value }) => [name, value])
);
const output = execFileSync(
  '/bin/bash',
  ['-c', `sh() { :; }; ${script.replace('exec ', 'bash ')}`],
  {
    env: {
      ...env,
      PATH: process.env.PATH,
      HIVE_WORK_ROOT: root,
      POD_NAME: 'ci-light-abc',
      ACTIONS_RUNNER_INPUT_JITCONFIG: jit,
    },
  }
).toString();
const files = JSON.parse(Buffer.from(output, 'base64').toString());
console.log(JSON.parse(Buffer.from(files['.runner'], 'base64').toString()));
