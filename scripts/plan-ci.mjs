// GitHub matches pull_request paths against the cumulative PR. Suppress repeat
// work only for inert updates to a merge result we can prove already passed.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { githubApi } from './github-api.mjs';

const marker =
  /^# \.gitkeep file auto-generated at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z for PR creation at branch [\w./-]+ for issue https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+\n?$/;
const session =
  /^dev\/log\/issues\/\d+\/pulls\/\d+\/sessions\/[\w.-]+\/(?:metadata\.json|solve\.log|[\w.-]+\.jsonl)$/;
const sha = /^[a-f0-9]{40}$/;

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function inert(cwd, path, modes, blobs) {
  const placeholder = path === '.gitkeep' || path.endsWith('/.gitkeep');
  if (!placeholder && !session.test(path)) return false;
  return modes.every((mode, index) => {
    if (mode === '000000') return true;
    if (mode !== '100644') return false;
    if (!placeholder) return true;
    const blob = blobs[index];
    if (Number(git(cwd, 'cat-file', '-s', blob)) > 1024) return false;
    const content = git(cwd, 'cat-file', 'blob', blob);
    return content === '' || marker.test(content);
  });
}

function changes(cwd, from, to) {
  const raw = git(
    cwd,
    'diff',
    '--no-renames',
    '--raw',
    '--no-abbrev',
    '-z',
    from,
    to,
    '--'
  );
  const fields = raw.split('\0');
  const inputs = [];
  for (let i = 0; i < fields.length - 1; i += 2) {
    const header = fields[i];
    const path = fields[i + 1];
    const match =
      /^:(\d{6}) (\d{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) [ADMT]$/.exec(header);
    if (!match || !path || path.includes('\uFFFD'))
      throw new Error('Unknown Git record');
    if (!inert(cwd, path, match.slice(1, 3), match.slice(3)))
      inputs.push([header, path]);
  }
  return { empty: !raw, inputs };
}

function onlyMetadata(cwd, before, head) {
  if (!sha.test(before) || !sha.test(head)) return false;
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
  let before = event.before;
  // Walk past consecutive no-op updates, never past a failed or pending run.
  for (const run of runs) {
    if (run.head_sha !== before) continue;
    if (
      run.conclusion !== 'success' ||
      run.event !== 'pull_request' ||
      run.path !== `.github/workflows/${workflow}` ||
      !Number.isSafeInteger(run.id)
    )
      return false;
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
    if (gate?.conclusion !== 'skipped') return false;
    const parent = git(cwd, 'rev-parse', `${before}^1`).trim();
    if (!onlyMetadata(cwd, parent, before)) return false;
    before = parent;
  }
  return false;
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
  const run = { skip: false, key: '' };
  try {
    const head = git(cwd, 'rev-parse', 'HEAD').trim();
    if (name === 'push' && event.after === head) {
      return { ...run, skip: onlyMetadata(cwd, event.before, head) };
    }
    if (name !== 'pull_request') return run;
    const pr = event.pull_request;
    const base = pr.base.sha;
    const tip = pr.head.sha;
    if (
      !sha.test(base) ||
      !sha.test(tip) ||
      git(cwd, 'rev-list', '--parents', '-1', head).trim() !==
        `${head} ${base} ${tip}`
    )
      return run;
    const { empty, inputs } = changes(cwd, base, head);
    if (!empty && !inputs.length) return { ...run, skip: true };
    const key = createHash('sha256')
      .update(JSON.stringify([event.number, pr.draft, base, inputs]))
      .digest('hex');
    const skip =
      event.action === 'synchronize' &&
      event.after === tip &&
      onlyMetadata(cwd, event.before, tip) &&
      (await verified({ cwd, api, repo, workflow, event, key }));
    return { skip, key };
  } catch (error) {
    if (debug)
      console.log(
        'CI comparison unavailable',
        error.name,
        error.status ?? error.code
      );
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
  appendFileSync(env.GITHUB_OUTPUT, `skip=${plan.skip}\nkey=${plan.key}\n`);
}
