# Delivery audit for PR 23

This ledger covers every closed issue and merged PR before #22. The number in each key identifies its source. [Original descriptions](history.jsonl) include the complete acceptance lists. See also [review decisions](pr2-feedback.jsonl), [issue 22](issue.json), [follow-up](follow-up.json) and the [platform audit](README.md). Rows for aggregate issues inherit every child row. A merged PR proves integration only.

A **checked** row identifies the contract covered by the cited test or document. The test suites still have to pass on the candidate. **External** rows are unfinished. They require authorized infrastructure, credentials or independent measurements. The last column points to the existing check, matrix or procedure, including for the unfinished rows. A passing PR check cannot certify these outcomes.

Run `node scripts/check-delivery.mjs` for strict validation. Pipeline Status on PRs lists the external prerequisites and rejects missing requirements, unsupported states or broken evidence. On main it also fails on every unresolved prerequisite. Record a successful external run in the evidence directory alongside this ledger with the tested revision, run URL and observed result before changing its state. Each `evidence/<key>.json` must include `key`, `revision` (40 lowercase hex digits), `run` (HTTPS), `result` (success) and `observed` (what the run proved). The checker validates report structure. Reviewers must verify the linked evidence. Keep private secrets and customer data out of reports.

Release Preflight requires independent prerequisites before publication. Only the two results produced by publishing itself (9.publisher and 19.publish) can remain outstanding at that step. Pipeline Status still reports a failure until both are recorded.

| Key | State | Requirement and evidence boundary | Repository path |
| --- | --- | --- | --- |
| 1.fleet | checked | Scale by job and machine with Minikube, ARC and GitLab Helm. Generate, extend, deploy and reconfigure Ansible and Terraform from the CLI or library and prepare a reviewable PR. | tests/hive-infrastructure.test.js |
| 1.capacity | checked | Size low-cost Contabo and Hetzner hosts and custom inventory, including 6 CPU, 12 GB, 200 GB and minimum versus recommended CPU and GPU profiles. Compare offers against the requested monthly price at purchase. | docs/case-studies/issue-1/README.md |
| 1.scopes | checked | Configure private repository, organization, project and group access, credentials, labels, tags and authorized identities. | tests/hive-infrastructure.test.js |
| 1.market | checked | Self-host or sell spare capacity with caps, usage pricing, prepaid credit, refunds, disputes, matching wholesale offers, hub procurement and drain. | tests/hive-control.test.js |
| 1.operations | checked | Docker and Helm SaaS, authenticated APIs, portal and landing page, Prometheus and Grafana, generated CLI reference and deployment instructions. | docs/hive-runners.md |
| 1.research | checked | Collect data, scope core and optional capabilities, compare competitors and document plans and security boundaries. | docs/case-studies/issue-1/competitors.md |
| 2.data | checked | Links Notation, Link CLI data path, durable ledger, migration and restart recovery. | tests/hive-ledger.test.js |
| 2.review | checked | Customer-selected resources, shared and dedicated isolation, GPU and mixed fleets, account client and UI, command input safeguards. Review waived live VPS purchases and external Stripe calls. | dev/log/issues/22/pulls/23/pr2-feedback.jsonl |
| 2.private | external | Run registered private jobs on both platforms including GPU and mixed tenant isolation. Supply dedicated hosts and test credentials. | docs/case-studies/issue-1/README.md |
| 3.audit | checked | Compare the entire template tree, follow CI practices, preserve logs and track the five upstream reports. | dev/log/issues/3/pulls/4/README.md |
| 3.pages | external | Enable GitHub Actions as the Pages source and verify the actual artifact deployment. | tests/check-pages.test.js |
| 3.graph | external | Enable the dependency graph and grant dependency comparison access. Verify a successful review. | tests/dependency-graph.test.js |
| 4.ci | checked | Check cumulative merge diffs, renames, changed-file warnings, Docker triggers, deadlines, cancellation, cleanup, secret scanning and artifact transport. | tests/ci-audit-regressions.test.js |
| 4.release | checked | Isolate PR code from secrets, retain main and manual publication preflight and actionable prerequisite errors. | tests/release-preflight.test.js |
| 5.budgets | checked | Reserve 49 percent of free capacity by default, allow 50 percent free or 50–80 percent total. Account for overhead, active usage and claims across CPU, memory and storage. | tests/hive-local.test.js |
| 5.pressure | checked | Select zero, one or multiple jobs. Reject stale, missing or mismatched host, VM and node samples. Recover, reconcile after restart and drain without preemption. | tests/hive-local.test.js |
| 5.tree | checked | Exercise bounded CPU, RAM, descendant and filesystem pressure. Enforce limits in supported worker trees and document continuous reserve limitations. | experiments/local-workers/linux-docker.mjs |
| 5.nested | checked | Run a nested esbuild daemon on disposable Linux hosts. Check the worker cgroup and mount namespace, a live rebuild and rejection of output on a full workspace. Restricted workers disallow privileged daemons and host sockets. | experiments/local-workers/pressure.sh |
| 6.lifecycle | checked | Install, start, drain and stop a multi-worker controller. Distinguish controller, host and worker OS and architecture. Reject Windows containers and emulation independently. | tests/hive-local.test.js |
| 6.nodes | checked | Docker Engine, single and distributed Swarm with node-local storage, kind, Minikube and k3s. Verify measured placement and Linux amd64 and arm64 containment. | .github/workflows/local-workers.yml |
| 6.native | external | Supply and verify whole-guest containment adapters for Apple-hosted macOS and native Windows. Only lifecycle, guest registration and probe contracts ship. | examples/hive-runners/local/native-worker.mjs |
| 6.matrix | external | Run concurrent private jobs, rotate credentials, restart, route architectures and recover from pressure on every matrix row including Desktop Linux containers, Desktop Kubernetes and full clusters. | docs/hive-runners-local.md |
| 7.scope | checked | Single PR 8 grouped issues 5 and 6 with separate closing references. Their live criteria remain mandatory. | dev/log/issues/22/pulls/23/history.jsonl |
| 8.recovery | checked | Exercise local admission and lifecycle integration, transient link errors, artifact discovery and namespace service account readiness. | experiments/local-workers/linux-orchestrators.mjs |
| 9.bootstrap | checked | The public registry now contains 0.11.31. Do not recreate a first-publish credential. | docs/npm-bootstrap.md |
| 9.publisher | external | Configure npm trusted publishing for release.yml, confirm token removal and revocation including organization access, and verify an OIDC-only publication. | docs/npm-bootstrap.md |
| 10.dependencies | checked | Preserve tar compatibility, artifact adapter, lock validation and dependency audit checks for all three npm projects. | scripts/check-tar-compat.mjs |
| 11.classes | checked | Fixed versus equal split, per-node reserve and overhead, automatic maxima, reject infeasible classes or minimums, capacity CLI and requests and limits. | tests/hive-classes.test.js |
| 11.priority | checked | Exercise heavy before light without evicting running jobs, with spread and packing policies. | experiments/local-workers/k3s-runner-classes.mjs |
| 12.queue | checked | Test all three strategies around 61.8 percent, settling and weighted reservations, start interval, stale samples, cgroup memory, pluggable quotas, config precedence, fixedShare and queue metrics. | tests/hive-pooled.test.js |
| 12.host | external | Verify host-wide exclusivity with registered persistent and ephemeral jobs. The optional job slice probe observes external occupancy at admission. Direct ARC and persistent listeners bypass local JIT admission. | docs/hive-runners-local.md |
| 13.labels | checked | Match label subsets with or without self-hosted, reject ambiguous overlaps, enforce priority and optional host routing. | tests/hive-labels.test.js |
| 14.service | checked | Version pin, stable prefix, idle-only update, bounded polling, decrease and registration cleanup. | tests/hive-host-operations.test.js |
| 14.playbook | external | Repeat the playbook on a registered host, change versions during work and verify idle removal of the remote GitHub registration. | docs/hive-runners.md |
| 15.slice | checked | Set cgroup v2 high, maximum, swap and CPU controls. Inspect container PIDs under the slice and change the limit without restarting work. | experiments/local-workers/host-docker-budget.sh |
| 16.trust | checked | Reject paid and seller host Docker, document trust, socket group and workspace mapping. Test a job container with PostgreSQL services. | experiments/local-workers/host-docker-budget.sh |
| 16.job | external | Run the registered private container and PostgreSQL workflow through the native runner on both platforms. | docs/gitlab-runners.md |
| 17.cluster | checked | Pin k3s, join agents and reset explicitly. Test scheduling on a three-node k3d cluster. | experiments/local-workers/k3s-runner-classes.mjs |
| 17.rebuild | external | Provision three independent hosts, apply twice and verify ARC placement on all nodes before and after rebuild. | docs/hive-runners.md |
| 18.cleanup | checked | Preserve live and unknown resources, collect owned orphans, classify OOM, record peak anonymous memory and expose dashboard metrics. | experiments/local-workers/host-operations-test.py |
| 18.retry | checked | Log at most two retries, refuse superseded work, ordinary failures and missing evidence, and recheck before mutation. | tests/hive-gitlab-retry.test.js |
| 19.publish | external | Publish a tagged release including pending changesets and a changelog with release authorization. | docs/CONTRIBUTING.md |
| 19.private | external | Verify at least one matrix row with a real private GitHub job and preserve its run link. | docs/hive-runners-local.md |
| 20.scope | checked | PR 21 grouped issues 11 through 19 with individual closing references. Retain all child checks including release and live work. | dev/log/issues/22/pulls/23/history.jsonl |
| 21.integration | checked | Exercise combined classes, pooled and persistent modes, host budgets, trusted workloads and recovery checks on the hosted matrix. | .github/workflows/local-workers.yml |
| 22.gitlab | checked | Test native classes, per-host identities, deployment order, exact tags, process and Docker executors, credentials and APIs. | tests/hive-gitlab-parity.test.js |
| 22.github | checked | Recheck GitHub and GitLab routing, priorities, labels, ownership, cross-pool secrets and replay-safe usage. | tests/hive-routing.test.js |
| 22.live | external | Verify end-to-end parity with private GitHub and GitLab registrations, persistent upgrades, GPU placement, container services, retries, metrics and billing. | docs/gitlab-runners.md |
| 22.study | checked | Archive the issue and reviews, evaluate upstream components, explain root causes and trace every platform adapter and verification plan in this PR. | dev/log/issues/22/pulls/23/README.md |
| 23.expansion | checked | Refresh competitor research and expand queue timing, execution, failure and cost telemetry and GitLab quota admission. | docs/case-studies/issue-1/competitors.md |
| 23.comparison | external | Obtain comparable competitor deployments and workloads and measure reliability and feature coverage. No evidence establishes universal superiority. | docs/case-studies/issue-1/competitors.md |
| 23.gate | checked | Inventory closed issues and merged PRs, enforce CI evidence, test negative cases, retain warnings and report unresolved requirements. | tests/delivery.test.js |
