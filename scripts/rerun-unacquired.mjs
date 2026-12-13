#!/usr/bin/env node
/**
 * Find the jobs of a workflow run that GitHub never started, and rerun them.
 *
 * When no hosted runner can be acquired (usually macOS arm64 under capacity
 * constraints) GitHub gives up with "The job was not acquired by Runner of
 * type hosted even after multiple attempts". The job ends `cancelled` or
 * `failure` with no runner name and no steps: no code ran, so the result
 * says nothing about the commit.
 *
 * Modes:
 *
 * - `rerun` (default; .github/workflows/rerun-unacquired.yml): reads the
 *   `workflow_run` event and calls "rerun failed jobs" for a failed run whose
 *   failure is fully explained by unacquired jobs. It does nothing when
 *   - no job is unacquired;
 *   - another job failed after running steps (a real failure is never
 *     rerun, and rerunning cannot turn that run green);
 *   - the run already reached its attempt limit, was rerun by someone else,
 *     or a newer run of the same workflow, branch and event exists.
 *   Status gates (`Pipeline Status`) fail because of the jobs they need, so
 *   their own failure does not block the rerun; it is rerun as a dependent.
 * - `report` (scripts/check-pipeline-status.sh): prints the unacquired jobs
 *   of the current attempt, one name per line. JOBS_JSON (a jobs API
 *   response) replaces the API request in tests.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { describe, githubApi } from './github-api.mjs';

import { isUnacquired, listJobs, rerunUnacquired } from '../src/rerun.js';
export {
  GATE_JOBS,
  MAX_ATTEMPTS,
  isUnacquired,
  classifyJobs,
  listJobs,
  rerunUnacquired,
} from '../src/rerun.js';

/** The unacquired jobs of the current attempt, for the status gate. */
export async function reportUnacquired(env, request) {
  const body = env.JOBS_JSON
    ? { jobs: JSON.parse(env.JOBS_JSON).jobs ?? [] }
    : {
        jobs: await listJobs(request, {
          repository: env.GITHUB_REPOSITORY,
          runId: env.GITHUB_RUN_ID,
          attempt: env.GITHUB_RUN_ATTEMPT || '1',
        }),
      };
  return body.jobs.filter(isUnacquired).map((job) => job.name);
}

function client(env) {
  return githubApi({
    token: env.GITHUB_TOKEN || env.GH_TOKEN,
    apiUrl: env.GITHUB_API_URL || undefined,
  });
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const mode = argv[0] || 'rerun';
  if (mode === 'report') {
    const names = await reportUnacquired(
      env,
      env.JOBS_JSON ? null : client(env)
    );
    for (const name of names) {
      console.log(name);
    }
    return;
  }
  if (mode !== 'rerun') {
    throw new Error(`Unknown mode: ${mode} (expected rerun or report)`);
  }
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  if (!event.workflow_run) {
    throw new Error('The event has no workflow_run; run this on workflow_run.');
  }
  await rerunUnacquired({
    request: client(env),
    repository: env.GITHUB_REPOSITORY,
    run: event.workflow_run,
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    const message = describe(error);
    // The status gate wraps a report failure in its own warning.
    if (process.argv[2] === 'report') {
      console.error(message);
    } else {
      console.log(
        `::error title=Rerun of unacquired jobs failed::${message
          .replaceAll('%', '%25')
          .replaceAll('\r', '%0D')
          .replaceAll('\n', '%0A')}`
      );
    }
    process.exitCode = 1;
  });
}
