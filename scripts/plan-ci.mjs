// GitHub matches pull_request paths against the cumulative PR. Suppress repeat
// work only for inert updates to a merge result we can prove already passed.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { changes, git } from './ci-inputs.mjs';
import { githubApi } from './github-api.mjs';

const sha = /^[a-f0-9]{40}$/;

function onlyMetadata(cwd, before, head) {
  if (!sha.test(before) || !sha.test(head)) {
    return false;
  }
  git(cwd, 'merge-base', '--is-ancestor', before, head);
  const delta = changes(cwd, before, head);
  return !delta.empty && !delta.inputs.length;
}

// A run's head_sha identifies the PR tip, not the tested merge. The successful
// status job records a digest of the actual merged inputs, PR, base and tier.
async function verified({ cwd, api, repo, workflow, event, key }) {
  const prefix = `/repos/${repo}/actions`;
  const branch = encodeURIComponent(event.pull_request.head.ref);
  const { workflow_runs: runs } = await api(
    'GET',
    `${prefix}/workflows/${workflow}/runs?event=pull_request&branch=${branch}&per_page=10`
  );
  // A push and ready_for_review can share a timestamp. The API can list
  // the earlier draft first even when the ready run has already passed.
  if (!runs.every((item) => Number.isSafeInteger(item.run_number))) {
    return false;
  }
  const newestFirst = [...runs].sort((a, b) => b.run_number - a.run_number);
  let before = event.before;
  // Walk past consecutive no-op updates, never past a failed or pending run.
  for (const run of newestFirst) {
    if (run.head_sha !== before) {
      continue;
    }
    if (
      run.conclusion !== 'success' ||
      run.event !== 'pull_request' ||
      run.path !== `.github/workflows/${workflow}` ||
      !Number.isSafeInteger(run.id)
    ) {
      return false;
    }
    const { jobs } = await api(
      'GET',
      `${prefix}/runs/${run.id}/jobs?per_page=100`
    );
    const gate = jobs.find((job) => job.name === 'Pipeline Status');
    if (gate?.conclusion === 'success') {
      return gate.steps.some(
        (step) =>
          step.name === `Setup Node.js for inputs ${key}` &&
          step.conclusion === 'success'
      );
    }
    if (gate?.conclusion !== 'skipped') {
      return false;
    }
    const parent = git(cwd, 'rev-parse', `${before}^1`).trim();
    if (!onlyMetadata(cwd, parent, before)) {
      return false;
    }
    before = parent;
  }
  return false;
}

// A metadata push must not turn a red main green. Only widen the event
// range to an earlier successful push. Never use a newer or unrelated run.
async function planPush({ cwd, api, repo, workflow, event }, head, run) {
  const before = event.before;
  if (
    !sha.test(before) ||
    event.after !== head ||
    !event.ref.startsWith('refs/heads/')
  ) {
    return run;
  }
  git(cwd, 'merge-base', '--is-ancestor', before, head);
  const branch = encodeURIComponent(event.ref.slice('refs/heads/'.length));
  const { workflow_runs: runs } = await api(
    'GET',
    `/repos/${repo}/actions/workflows/${workflow}/runs?event=push&branch=${branch}&status=success&per_page=100`
  );
  const green = new Set(
    runs
      .filter(
        (item) =>
          item.event === 'push' &&
          item.conclusion === 'success' &&
          item.path === `.github/workflows/${workflow}`
      )
      .map((item) => item.head_sha)
  );
  if (green.has(before)) {
    return { ...run, skip: onlyMetadata(cwd, before, head) };
  }
  const ancestors = git(
    cwd,
    'rev-list',
    '--first-parent',
    '--max-count=1000',
    before
  )
    .trim()
    .split('\n');
  return {
    ...run,
    compareBase: ancestors.find((id) => green.has(id)) ?? before,
  };
}

async function planPullRequest({ cwd, event, api, repo, workflow }, head, run) {
  const pr = event.pull_request;
  const base = pr.base.sha;
  const tip = pr.head.sha;
  if (
    !sha.test(base) ||
    !sha.test(tip) ||
    git(cwd, 'rev-list', '--parents', '-1', head).trim() !==
      `${head} ${base} ${tip}`
  ) {
    return run;
  }
  const { empty, inputs } = changes(cwd, base, head);
  if (!inputs.length && (!empty || onlyMetadata(cwd, event.before, tip))) {
    return { ...run, skip: true };
  }
  const key = createHash('sha256')
    .update(JSON.stringify([event.number, pr.draft, base, inputs]))
    .digest('hex');
  const skip =
    event.action === 'synchronize' &&
    event.after === tip &&
    onlyMetadata(cwd, event.before, tip) &&
    (await verified({ cwd, api, repo, workflow, event, key }));
  return { ...run, skip, key };
}

export async function planCi({
  cwd = '.',
  name,
  event,
  workflow,
  api,
  repo,
  debug = false,
}) {
  const run = {
    skip: false,
    key: '',
    compareBase: name === 'push' && sha.test(event.before) ? event.before : '',
  };
  const context = { cwd, event, workflow, api, repo };
  try {
    const head = git(cwd, 'rev-parse', 'HEAD').trim();
    if (name === 'push') {
      return await planPush(context, head, run);
    }
    if (name === 'pull_request') {
      return await planPullRequest(context, head, run);
    }
    return run;
  } catch (error) {
    if (debug) {
      console.log(
        'CI comparison unavailable',
        error.name,
        error.status ?? error.code
      );
    }
    return run;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const env = process.env;
  const plan = await planCi({
    name: env.GITHUB_EVENT_NAME,
    event: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')),
    workflow: env.CI_WORKFLOW,
    repo: env.GITHUB_REPOSITORY,
    api: githubApi({ token: env.GITHUB_TOKEN, apiUrl: env.GITHUB_API_URL }),
    debug: env.CI_SCRIPTS_DEBUG === '1',
  });
  console.log(
    plan.skip
      ? 'Only placeholders or session records changed. No checks needed.'
      : 'Running normal workflow selection.'
  );
  appendFileSync(
    env.GITHUB_OUTPUT,
    `skip=${plan.skip}\nkey=${plan.key}\ncompare-base=${plan.compareBase}\n`
  );
}
