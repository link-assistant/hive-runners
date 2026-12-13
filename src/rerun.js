import { URLSearchParams } from 'node:url';

export const GATE_JOBS = ['Pipeline Status'];
export const MAX_ATTEMPTS = 3;
const FAILED = new Set(['failure', 'cancelled', 'timed_out']);

/** A job GitHub gave up on before any runner picked it up. */
export function isUnacquired(job) {
  return (
    (job?.conclusion === 'cancelled' || job?.conclusion === 'failure') &&
    !job.runner_name &&
    (job.steps ?? []).length === 0
  );
}

/**
 * Split the failed jobs of one attempt.
 * @returns {{unacquired: string[], failed: string[]}} `failed` are the jobs
 *   that ran and failed, other than status gates.
 */
export function classifyJobs(jobs, { gateJobs = GATE_JOBS } = {}) {
  const unacquired = [];
  const failed = [];
  for (const job of jobs) {
    if (isUnacquired(job)) {
      unacquired.push(job.name);
    } else if (FAILED.has(job.conclusion) && !gateJobs.includes(job.name)) {
      failed.push(job.name);
    }
  }
  return { unacquired, failed };
}

/** Every job of one run attempt, following pagination. */
export async function listJobs(request, { repository, runId, attempt }) {
  const jobs = [];
  for (let page = 1; ; page++) {
    const body = await request(
      'GET',
      `/repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`
    );
    const batch = body?.jobs ?? [];
    jobs.push(...batch);
    if (batch.length < 100 || jobs.length >= (body.total_count ?? 0)) {
      return jobs;
    }
  }
}

/** Why the run must be left alone, or '' when it can be rerun. */
async function reasonToSkip(request, repository, run, maxAttempts) {
  if (run.conclusion !== 'failure') {
    return `the run concluded ${run.conclusion}, not failure`;
  }
  if (run.run_attempt >= maxAttempts) {
    return `attempt ${run.run_attempt} reached the limit of ${maxAttempts}`;
  }
  const current = await request(
    'GET',
    `/repos/${repository}/actions/runs/${run.id}`
  );
  if (current.status !== 'completed' || current.run_attempt > run.run_attempt) {
    return `the run was already rerun (attempt ${current.run_attempt}, ${current.status})`;
  }
  if (!run.head_branch || !run.workflow_id) {
    return '';
  }
  const query = new URLSearchParams({
    branch: run.head_branch,
    event: run.event,
    per_page: '1',
  });
  const { workflow_runs: latest = [] } = await request(
    'GET',
    `/repos/${repository}/actions/workflows/${run.workflow_id}/runs?${query}`
  );
  if (latest[0] && latest[0].id > run.id) {
    return `newer run ${latest[0].id} of ${run.head_branch} supersedes it`;
  }
  return '';
}

/**
 * Decide on and perform the rerun of one completed run.
 * @returns {Promise<{action: 'rerun'|'skip', reason: string, unacquired: string[], failed: string[]}>}
 */
export async function rerunUnacquired({
  request,
  repository,
  run,
  maxAttempts = MAX_ATTEMPTS,
  gateJobs = GATE_JOBS,
  log = console.log,
  infrastructureFailure = () => false,
}) {
  const label = `${run.name ?? 'workflow'} run ${run.id} attempt ${run.run_attempt}`;
  let reason = await reasonToSkip(request, repository, run, maxAttempts);
  let unacquired = [];
  let failed = [];
  let infrastructureOom = [];
  if (!reason) {
    const jobs = await listJobs(request, {
      repository,
      runId: run.id,
      attempt: run.run_attempt,
    });
    const confirmed = jobs.filter(
      (job) =>
        FAILED.has(job.conclusion) &&
        infrastructureFailure(job) &&
        !gateJobs.includes(job.name)
    );
    infrastructureOom = confirmed.map(({ name }) => name);
    ({ unacquired, failed } = classifyJobs(
      jobs.filter((job) => !confirmed.includes(job)),
      { gateJobs }
    ));
    if (unacquired.length === 0 && infrastructureOom.length === 0) {
      reason = 'every failed job ran on a runner';
    } else if (failed.length > 0) {
      reason = `${failed.join(', ')} failed after running steps; fix them and push`;
    }
  }
  if (unacquired.length > 0) {
    log(
      `::warning title=Hosted runner not acquired::${label}: ${unacquired.join(', ')}. GitHub could not provide a runner; no code ran.`
    );
  }
  if (infrastructureOom.length > 0) {
    log(`Infrastructure OOM in ${label}: ${infrastructureOom.join(', ')}.`);
  }
  const oomResult = infrastructureOom.length ? { infrastructureOom } : {};
  if (reason) {
    log(`Not rerunning ${label}: ${reason}.`);
    return { action: 'skip', reason, unacquired, failed, ...oomResult };
  }
  await request(
    'POST',
    `/repos/${repository}/actions/runs/${run.id}/rerun-failed-jobs`
  );
  log(
    `Reran the failed jobs of ${label} (${[...unacquired, ...infrastructureOom].join(', ')} and their dependents).`
  );
  return { action: 'rerun', reason: '', unacquired, failed, ...oomResult };
}
