import { gitlabClient } from './gitlab.js';
import { gitlabScope, match, integer, requireValue, secret } from './config.js';
import { evidence } from './retry-jobs.js';
import { HttpError } from './http.js';

const infrastructureFailures = new Set([
  'runner_system_failure',
  'scheduler_failure',
  'api_failure',
]);

function requirePipeline(selected, pipeline) {
  requireValue(
    selected?.id === Number(pipeline) && typeof selected.ref === 'string',
    'GitLab returned an unexpected pipeline'
  );
}

function eligibleJob(records, { scope, origin }, pipeline, job) {
  return (
    infrastructureFailures.has(job.failure_reason) ||
    (job.failure_reason === 'script_failure' &&
      records.some(
        (record) =>
          record.platform === 'gitlab' &&
          record.origin === origin &&
          record.repository === scope &&
          record.run === String(pipeline) &&
          record.job === String(job.id) &&
          record.runner === String(job.runner?.id) &&
          record.infrastructureOom === true &&
          record.oomKill > 0 &&
          record.oomAt >= Date.parse(job.started_at) &&
          record.oomAt <= Date.parse(job.finished_at) + 3000
      ))
  );
}

async function retrySelected(client, scope, job, results, log) {
  try {
    const result = await client.retryJob(scope, job.id);
    results.push({ job: job.id, retry: result.id });
    log(`Retried GitLab job ${job.id} after ${job.failure_reason}.`);
  } catch (error) {
    if (!(error instanceof HttpError) || ![400, 409].includes(error.status)) {
      throw error;
    }
    log(
      `Skipped GitLab job ${job.id} after a concurrent retry or changed state.`
    );
  }
}

// Read include_retried history before every write; never retry ordinary test failures.
export async function retryGitlabJobs(
  { scope, pipeline, origin = 'https://gitlab.com', directory },
  { env, fetcher, log = console.error }
) {
  match(scope, gitlabScope, 'GitLab project');
  requireValue(scope.includes('/'), 'Retry jobs requires a GitLab project');
  integer(Number(pipeline), 1, Number.MAX_SAFE_INTEGER, 'GitLab pipeline ID');
  const client = gitlabClient(
    origin,
    secret('HIVE_GITLAB_TOKEN', env),
    fetcher
  );
  await client.privateScope(scope, 'project');
  const selected = await client.pipeline(scope, Number(pipeline));
  requirePipeline(selected, pipeline);
  const latest = await client.listPipelines(scope, selected.ref);
  if (latest[0]?.id !== selected.id || selected.status !== 'failed') {
    log(`Skipped superseded or non-failed GitLab pipeline ${pipeline}.`);
    return [];
  }
  const jobs = await client.pipelineJobs(scope, selected.id);
  const records = await evidence(directory);
  const eligible = (job) =>
    eligibleJob(records, { scope, origin }, selected.id, job);
  const groups = Map.groupBy(jobs, (job) =>
    JSON.stringify([job.name, job.stage])
  );
  const current = [...groups.values()].map(
    (history) => history.toSorted((a, b) => b.id - a.id)[0]
  );
  if (current.some((job) => job.status === 'failed' && !eligible(job))) {
    log(`Skipped pipeline ${pipeline}: it includes an ordinary job failure.`);
    return [];
  }
  const results = [];
  for (const job of current) {
    const history = groups.get(JSON.stringify([job.name, job.stage]));
    if (job.status !== 'failed' || !eligible(job) || history.length >= 3) {
      continue;
    }
    // Resolve stale snapshots and concurrent manual retries immediately before mutation.
    const fresh = await client.pipelineJobs(scope, selected.id);
    if (
      fresh.some(
        (entry) =>
          entry.name === job.name &&
          entry.stage === job.stage &&
          entry.id > job.id
      )
    ) {
      continue;
    }
    const latestBeforeWrite = await client.listPipelines(scope, selected.ref);
    if (latestBeforeWrite[0]?.id !== selected.id) {
      break;
    }
    await retrySelected(client, scope, job, results, log);
  }
  return results;
}
