# GitLab runner configuration

Hive uses the official GitLab Runner and Helm chart. It keeps GitHub ARC and
GitLab authentication separate while sharing fleet capacity, provisioning,
private billing, supplier quotes, control-plane metrics and local admission.
See the [fleet guide](hive-runners.md#connect-gitlab) for credentials, private
project/group checks, signed job events, self-managed origins and CA trust.

## Tags and identities

GitLab tags are case sensitive. Jobs request a subset of a runner's configured
tags. Hive never treats `linux`, `arm64` or `self-hosted` as implicit GitLab tags.
A runner accepts tagged jobs only. Use at most 50 tags, including the host tag.

```sh
hive-runners gitlab-create --scope your-group/private-project --name ci-light --labels ci-light,Build
hive-runners gitlab-tag --id 101 --labels ci-light,Build
```

Keep the returned authentication token out of logs. Deployment checks the token,
runner ID, exact tag set, enabled state and private project/group boundary before
running Ansible. Every distinct class or host tag set requires a distinct GitLab
runner ID and token. Hive does not silently retag a shared server-side identity.

## Classes, placement and k3s

The [class example](../examples/hive-runners/gitlab-classes.lino) defines light
and heavy jobs on two k3s nodes. Create `ci-light` and `ci-heavy` runners first,
replace the example IDs, and set their token variables. Each class gets a Helm
release, authentication Secret, concurrency ceiling, CPU/memory/disk requests,
optional CPU limit and a non-preempting PriorityClass. The `mostAllocated`
scheduler setting uses the shared k3s scheduler profile. The default scheduler
uses a spread preference across k3s nodes. GitLab keeps one long-lived polling
manager available for the whole class maximum, including its configured minimum
and warm capacity. Like ARC Kubernetes mode, job pods are created after acquisition;
Hive does not precreate idle GitLab job pods. Fleet `process` runs the job script
directly in a dedicated unprivileged native Kubernetes job pod using `runnerImage`.
It shares the resource, tokenless pod and placement policies with
`kubernetes-novolume`; host shell execution belongs to persistent pools.

For exact host placement, add `hostLabel true` and a host binding map to the pool
or class. Its keys must cover the selected inventory nodes:

```json
{
  "hostLabel": true,
  "gitlabRunners": {
    "node-1": { "gitlabRunnerId": 104, "credentialsEnv": "NODE_ONE_TOKEN" },
    "node-2": { "gitlabRunnerId": 105, "credentialsEnv": "NODE_TWO_TOKEN" }
  }
}
```

Their tags include the class/pool tags and their inventory name. A job with
`tags: [ci-heavy, node-2]` selects the corresponding identity and node. Removed
class releases stop polling and finish active jobs before Helm and their Secret
are removed. A failed drain preserves the release for another reconciliation.

Minikube supports CPU and NVIDIA GPU jobs through the Kubernetes executor. k3s
supports CPU pools on inventory nodes. Paid GitLab pools require one runner
identity; per-host identity maps are for private pools. GPU k3s, paid host Docker and
job-isolation process pools retain their existing refusals on both platforms.

The k3s server and then the configured agents determine placement order. Extra identity bindings are invalid. When splitting a ceiling across hosts, the first hosts get any remainder. A zero-slot release has no polling manager. The authenticated Jobs API confirms the runner ID for metering. Shared tags use configured priority for queued demand until an authorized identity is known. See [pooled API quotas](hive-runners-local.md) and [completion metrics](hive-runners.md#job-completion-metrics).

## Persistent Linux runners

The [persistent example](../examples/hive-runners/gitlab-persistent.lino) pins
the official binary and both architecture SHA-256 values from the
[18.6.1 checksum manifest](https://gitlab-runner-downloads.s3.amazonaws.com/v18.6.1/release.sha256).
Update the version and hashes together when choosing a newer release.
`process` selects the shell executor under the dedicated `hive-static` build
user. `hostDocker` selects GitLab's native Docker executor. Use trusted private
code for these host executors. The root-owned token config has mode 0600 and is
never passed in Ansible command arguments.

One systemd manager per pool and host supplies `count` concurrent jobs. Repeated
convergence preserves its configuration and running service. Changes send
SIGQUIT and wait for all active jobs before changing files or starting the new
manager. A busy drain reaches `waitSeconds`, reports failure and preserves its
configuration; it never force-kills the jobs. Lowering `count` to zero removes
the manager unit and local credential after draining. The operator-created
GitLab runner identity remains registered. `hostLabel` uses the same explicit
host binding map as the fleet executor.

## Trusted host Docker operations

GitLab k3s managers mount their node's Docker socket and are pinned to that node.
Concurrency is divided across nodes. GitLab's Docker executor creates the job,
helper, services and a per-job network directly. It supplies the configured
cgroup parent to job and service containers. Persistent managers use the same
native executor. GitHub continues to use its existing Docker adapter.

The native-label adapter exports aggregate job anonymous memory and OOM metrics
through the existing node_exporter textfile directory. Evidence includes origin,
project, pipeline, job ID and runner ID. Hive cleanup requires prior job evidence
for native networks and skips resources while any GitLab manager is running on
the host, preserving ambiguous owners. GitLab normally removes its own job
containers and networks. Persistent Docker caching is disabled; Hive leaves
unknown volumes and operator-managed shared volumes alone.

Use a trusted operator with private project API access to retry infrastructure
failures in a selected pipeline:

```sh
hive-runners retry-jobs --platform gitlab --scope your-group/private-project \
  --workflow 123 --origin https://gitlab.com \
  --evidence-dir /var/lib/hive-runners/jobs
```

`--workflow` is the numeric pipeline ID on GitLab. The latest failed pipeline for
its ref may retry explicit runner system, scheduler and API failures. A
script failure requires matching host/parent OOM evidence for the exact origin,
project, pipeline, job, runner and execution interval. A container's own memory
limit does not qualify. An ordinary failure blocks the pipeline. Retried job
history caps attempts at the initial job plus two retries; fresh API reads guard
against superseding pipelines and concurrent replacements. GitLab's own
[`retry`](https://docs.gitlab.com/ci/yaml/#retry) syntax is an alternative; using
both policies can consume the same retry allowance.

## Validation boundary

The [issue case study](../dev/log/issues/22/pulls/23/README.md) maps public APIs,
configuration, native adapters and shared features to regressions. Mock API and
host fixtures verify contracts. Actual GitLab registration, private group job
routing, job/service execution, reapply, graceful drain, GPU access and native
macOS/Windows execution still require authorized external test scopes and hosts.
Those live observations have not been claimed as complete.

Ambiguous stuck/timeout failures are left for operator diagnosis. Only explicit
runner system, scheduler or API failures, or exact parent OOM evidence for a
script failure, qualify for the retry command.
