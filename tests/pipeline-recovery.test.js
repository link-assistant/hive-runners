import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { it } from 'test-anywhere';
import { itUnless, noPosixShell, sandboxed } from './helpers/skip.js';
import { archiveScanner } from '../scripts/check-secrets.mjs';

const read = (file) => readFileSync(file, 'utf8');
it('batches complete named archive members', () => {
  const inputs = [];
  const batch = archiveScanner((data) => inputs.push(data.toString()), 12);
  for (const name of ['a', 'b', 'c']) {
    batch.add(name, Buffer.from('123'));
  }
  batch.flush();
  assert.deepEqual(inputs, ['\na\n123\nb\n123', '\nc\n123']);
});
it('keeps individual Actions updates and isolates the pinned pedantic audit', () => {
  const actions = parse(read('.github/dependabot.yml')).updates.find(
    (x) => x['package-ecosystem'] === 'github-actions'
  );
  assert.equal(actions.groups, undefined);
  const step = parse(
    read('.github/workflows/workflows.yml')
  ).jobs.zizmor.steps.find((x) => x.run?.includes('--persona pedantic'));
  assert.doesNotMatch(step.run, /\bpipx\s+run\b/);
  assert.match(step.run, /python3 -m venv "\$RUNNER_TEMP\/zizmor-venv"/);
  assert.match(
    step.run,
    /"\$RUNNER_TEMP\/zizmor-venv\/bin\/pip" install .*zizmor==1\.33\.1/
  );
  assert.match(step.run, /"\$RUNNER_TEMP\/zizmor-venv\/bin\/zizmor" --config/);
});
it('retries incomplete Bun setup once with the same version and checks the executable', () => {
  const steps = parse(read('.github/actions/setup-bun/action.yml')).runs.steps;
  assert.equal(steps[0].uses, steps[2].uses);
  assert.deepEqual(steps[0].with, steps[2].with);
  assert.equal(steps[0]['continue-on-error'], true);
  assert.equal(steps[1].run, 'sleep 5');
  assert.equal(steps[1].if, steps[2].if);
  assert.match(steps[2].if, /bun-path == ''/);
  assert.match(steps[3].run, /BUN_PATH.*--version/);
});
itUnless(sandboxed, noPosixShell)(
  'retries transient npm failures inside the budget and preserves flags and final status',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'install-'));
    try {
      writeFileSync(
        join(dir, 'npm'),
        `#!/bin/sh
echo "$*" >> "$CALLS"
if [ "$ERROR" = EAI_AGAIN ] && [ "$(wc -l < "$CALLS")" -gt 1 ]; then exit 0; fi
echo "$ERROR" >&2
exit 17
`,
        { mode: 0o755 }
      );
      writeFileSync(
        join(dir, 'sleep'),
        '#!/bin/sh\ncase "$1" in 2|4) exit 0;; *) exec /bin/sleep "$1";; esac\n',
        { mode: 0o755 }
      );
      for (const [error, count, status] of [
        ['EAI_AGAIN', 2, 0],
        ['EUSAGE', 1, 17],
        ['ENETUNREACH', 3, 17],
      ]) {
        const calls = join(dir, error);
        const result = spawnSync(
          'bash',
          [
            'scripts/run-with-budget-warning.sh',
            '30',
            'test',
            'npm',
            'ci',
            '--ignore-scripts',
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${dir}:${process.env.PATH}`,
              ERROR: error,
              CALLS: calls,
              BUDGET_POLL_SECONDS: '0.1',
            },
          }
        );
        assert.equal(result.status, status, result.stdout + result.stderr);
        assert.equal(read(calls), 'ci --ignore-scripts\n'.repeat(count));
        assert.match(result.stdout + result.stderr, new RegExp(error));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

itUnless(sandboxed, noPosixShell)(
  'runs the audit in job storage and propagates findings',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-'));
    try {
      const step = parse(
        read('.github/workflows/workflows.yml')
      ).jobs.zizmor.steps.find((x) => x.run?.includes('--persona pedantic'));
      writeFileSync(
        join(dir, 'python3'),
        `#!/bin/sh
set -eu
test "$1 $2 $3" = "-m venv $RUNNER_TEMP/zizmor-venv"
mkdir -p "$3/bin"
printf '%s\\n' '#!/bin/sh' 'test "$1" = install' > "$3/bin/pip"
printf '%s\\n' '#!/bin/sh' 'exit 13' > "$3/bin/zizmor"
chmod +x "$3/bin/pip" "$3/bin/zizmor"
`,
        { mode: 0o755 }
      );
      const env = {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        BUDGET_POLL_SECONDS: '0.1',
      };
      assert.equal(spawnSync('bash', ['-ec', step.run], { env }).status, 13);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
