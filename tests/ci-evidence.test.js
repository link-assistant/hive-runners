import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'test-anywhere';
import { parse } from 'yaml';
import { checkUpload } from '../scripts/check-codeql-upload.mjs';

const jobs = (name) =>
  parse(readFileSync(`.github/workflows/${name}.yml`, 'utf8')).jobs;

it('checks the stored analysis for the exact CodeQL upload and merge SHA', async () => {
  const env = {
    SARIF_ID: 'id',
    GITHUB_REPOSITORY: 'owner/repo',
    GITHUB_SHA: 'merge',
  };
  const good = {
    sarif_id: 'id',
    commit_sha: 'merge',
    error: '',
    warning: '',
    results_count: 0,
  };
  const wait = async () => {};
  let calls = 0;
  await checkUpload(
    async (method, path) => {
      assert.equal(method, 'GET');
      assert.match(path, /analyses\?sarif_id=id&/);
      return ++calls === 1 ? [] : [good];
    },
    env,
    wait
  );
  assert.equal(calls, 2);
  for (const response of [
    null,
    [],
    [{}],
    ...[
      { error: 'Unknown Error' },
      { warning: 'Incomplete analysis' },
      { results_count: 1 },
      { sarif_id: 'other' },
      { commit_sha: 'old' },
    ].map((change) => [good, { ...good, ...change }]),
  ]) {
    await assert.rejects(checkUpload(async () => response, env, wait));
  }
  const verify = jobs('security').codeql.steps.find((step) =>
    step.run?.includes('check-codeql-upload')
  );
  assert.equal(verify.env.SARIF_ID, '${{ steps.analyze.outputs.sarif-id }}');
});

it('has a single main-only writer for the shared npm download cache', () => {
  const release = jobs('release');
  const writes = Object.values(release).flatMap((job) =>
    job.steps.filter((step) => step.uses?.startsWith('actions/cache/save@'))
  );
  assert.equal(writes.length, 1);
  assert.match(
    writes[0].if,
    /github.event_name == 'push'.*default_branch.*matrix.runtime == 'node'/
  );
  assert.equal(writes[0].with.key, '${{ steps.root-cache.outputs.key }}');
  for (const job of Object.values(release)) {
    if (job.steps.some((step) => step.run?.endsWith(' npm ci'))) {
      assert.ok(
        job.steps.some((step) => step.uses === './.github/actions/root-cache')
      );
    }
  }
  assert.match(release.lint.if, /outputs.files-changed/);
  assert.ok(
    release.lint.steps.some((step) => step.run?.includes('check-secrets.mjs'))
  );
});

it('covers Python and requires CodeQL interpretation evidence on each leg', () => {
  const { codeql } = jobs('security');
  assert.deepEqual(codeql.strategy.matrix.include, [{ language: 'python' }]);
  const init = codeql.steps.find((s) => s.uses?.includes('codeql-action/init'));
  assert.equal(init.with['trap-caching'], false);
  const analyze = codeql.steps.find((s) => s.id === 'analyze');
  assert.match(
    analyze.env.CODEQL_ACTION_EXTRA_OPTIONS,
    /codeql-results\/interpreter/
  );
});
