// One record per configured pool. Commit alongside the job so a webhook
// redelivery or controller restart cannot double-count a completed job.
export function counters(store, pool) {
  return (
    store.get('job-metrics', pool) ?? {
      finished_jobs_total: 0,
      failed_jobs_total: 0,
      execution_seconds_total: 0,
      queue_seconds_total: 0,
      queue_samples_total: 0,
      charged_cents_total: 0,
    }
  );
}

export function observeCompletion(store, pool, job, started, charge) {
  const values = counters(store, pool);
  const wait =
    job.queued_duration === undefined
      ? (started - Date.parse(job.created_at)) / 1000
      : job.queued_duration;
  if (Number.isFinite(wait) && wait >= 0) {
    values.queue_samples_total++;
    values.queue_seconds_total += wait;
  }
  values.execution_seconds_total +=
    (Date.parse(job.completed_at) - started) / 1000;
  values.finished_jobs_total++;
  if (
    ['failure', 'failed', 'timed_out', 'startup_failure'].includes(
      job.conclusion
    )
  ) {
    values.failed_jobs_total++;
  }
  values.charged_cents_total += charge;
  store.put('job-metrics', pool, values);
}
