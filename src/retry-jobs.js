import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { githubScope, match, requireValue } from './config.js';
import { HttpError, httpClient } from './http.js';
import { githubToken } from './github.js';
import { rerunUnacquired } from './rerun.js';

export function matchesInfrastructureOom(records, scope, run, job) {
  const start = Date.parse(job.started_at);
  const end = Date.parse(job.completed_at);
  return records.some(
    (record) =>
      record?.infrastructureOom === true &&
      record.oomKill > 0 &&
      record.repository?.toLowerCase() === scope.toLowerCase() &&
      record.run === String(run.id) &&
      record.attempt === String(run.run_attempt) &&
      record.runner === job.runner_name &&
      (Number.isFinite(record.oomAt) &&
      Number.isFinite(start) &&
      Number.isFinite(end)
        ? record.oomAt >= start && record.oomAt <= end + 3000
        : record.job === job.name)
  );
}

export async function evidence(directory) {
  if (!directory) {
    return [];
  }
  const files = await readdir(directory, { withFileTypes: true });
  const result = [];
  for (const file of files) {
    if (!file.isFile() || !/^[0-9a-f-]{36}\.json$/.test(file.name)) {
      continue;
    }
    try {
      result.push(
        JSON.parse(await readFile(join(directory, file.name), 'utf8'))
      );
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }
  return result;
}

export async function retryJobs(
  { scope, workflow, directory },
  { env, run, fetcher, log = console.error }
) {
  match(scope, githubScope, 'GitHub repository scope');
  requireValue(scope.includes('/'), 'Retry jobs requires a GitHub repository');
  match(
    workflow,
    /^(?:[0-9]+|[A-Za-z0-9_.-]+\.ya?ml)$/,
    'GitHub workflow ID or filename'
  );
  const token = await githubToken(env, 'HIVE_GITHUB_TOKEN', run);
  const api = httpClient('https://api.github.com', {
    headers: {
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      accept: 'application/vnd.github+json',
    },
    fetcher,
  });
  const request = (method, path) => api(path, { method });
  const repository = await api(`/repos/${scope}`);
  requireValue(
    repository.private === true,
    'Retry jobs requires a private repository'
  );
  const records = await evidence(directory);
  const { workflow_runs: runs } = await api(
    `/repos/${scope}/actions/workflows/${workflow}/runs?status=failure&per_page=20`
  );
  const results = [];
  for (const run of runs) {
    if (run.head_repository?.full_name?.toLowerCase() !== scope.toLowerCase()) {
      continue;
    }
    try {
      results.push({
        run: run.id,
        ...(await rerunUnacquired({
          request,
          repository: scope,
          run,
          log,
          infrastructureFailure: (job) =>
            matchesInfrastructureOom(records, scope, run, job),
        })),
      });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 409) {
        throw error;
      }
      log(`Skipped run ${run.id} after a concurrent retry.`);
    }
  }
  return results;
}
