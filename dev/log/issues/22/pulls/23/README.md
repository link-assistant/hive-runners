# Issue 22 / PR 23 case study

Objective: implement GitLab equivalents for every existing runner feature, audit
GitHub support, preserve acceptance assertions, and verify this single PR. Do not
merge or publish. Live acceptance listed below remains unfinished.

## Inputs and requirements

Read [issue 22](https://github.com/link-assistant/hive-runners/issues/22), its
complete body and comment inventory (`issue.json`, `issue-comments.json`), PR
conversation, inline comments and reviews (`review-comments.json`, `reviews.json`).
The issue has no required sub-issues and no comments at the initial audit. The PR
initially contained only its start notification. The recent merged PR inventory
is `related-prs.json`; PR 21 added classes, persistent runners, k3s, host Docker,
telemetry and retries after the original GitLab implementation in PR 2. That
explains why GitLab already worked for fleet Kubernetes but lacked newer paths.

| Requirement from the issue | Plan and evidence | State |
| --- | --- | --- |
| Fully support GitLab runners, matching existing configuration/features | Inventory below; official native executor adapters instead of emulating GitHub protocols | Implemented contracts; live acceptance unfinished |
| Double-check GitHub Actions runner support | Preserve GitHub defaults; run existing infrastructure, classes, local, control, host-operation and retry assertions plus hosted runtime matrix | Focused tests pass; final hosted evidence pending |
| Collect issue data in this exact directory | Original issue, all comment/review inventories, related merged PR descriptions, source excerpts, initial CI failure | Collected |
| Deep case study and online additional facts | Root causes, alternatives, source list, protocol differences and verification boundary below | Recorded |
| Inventory every requirement and propose solutions/plans | This table, feature inventory, execution checklist | Recorded |
| Check existing components/libraries | Official Runner/Helm, ARC, GitBeaker assessment below | Recorded |
| One PR/session; no requested work deferred | One branch/coordinator; batch validation and one push per candidate; no merge | In progress; no live acceptance claimed |

## Root causes and decisions

GitLab Runners API uses server-owned identities and case-sensitive tag sets.
GitHub custom labels match case insensitively and add default OS/architecture
labels. The shared label helper incorrectly folded GitLab tags and excluded
GitHub default names even when they were explicit GitLab tags. Match mode now
flows from configuration through runner preflight, local queue admission, host
routing and durable webhook ingestion. The API refuses over-50 tag sets and
untagged work remains disabled.

GitLab local queue regressions also cover an explicit `linux` tag and refusal of its uppercase variant.

Newer GitHub-only guards rejected GitLab classes, k3s, persistent runners and
host Docker. Removing guards alone would accept configurations without behavior:
classes need independent tag identities, host labels need explicit per-host
identities, Helm needs one release and credential Secret for each, and a Docker
manager must run on the node owning its mounted socket. These are native adapter
contracts with validation and regression coverage. Duplicate identities and
missing host bindings fail before deployment.

The final parity audit also reproduced the fleet `process` configuration refusal.
GitLab's native Kubernetes executor runs these scripts directly in dedicated job
pods, retaining resource limits, placement and tokenless/unprivileged policies.
The new positive regression fails before removing the obsolete platform guard;
the existing explicit job-isolation restriction remains enforced. This native
adapter does not execute fleet scripts inside the polling manager.

GitLab's persistent runner is one root-owned manager per pool/host with bounded
job concurrency, rather than one GitHub listener registration per slot. The
build user is unprivileged for shell execution. Upgrades and count changes send
SIGQUIT and wait before changing the versioned binary path, unit or token file.
Busy drain failures preserve old configuration. Count zero removes local state
after drain and retains the operator-owned GitLab identity, rather than deleting
a shared registration. Fleet class removal follows the same drain-before-delete
rule, including conversion from the legacy single-release deployment.

GitLab Docker jobs bypass the GitHub shell wrapper. The new label adapter reads
official native job labels plus static Hive origin/runner labels; it shares
cgroup sampling, kernel OOM classification and Prometheus export. Cleanup skips
all native resources while a GitLab manager is running, requires prior root-owned
job evidence for networks, and preserves unknown volumes. Native per-job networks
and disabled persistent caching allow GitLab's own cleanup to remain primary.
GitLab has separate build and service cgroup settings; both are populated.

GitLab retries use failed pipeline job history including retried entries. They
require the latest failed pipeline for its ref, at most three total attempts,
fresh reads before each POST, and no ordinary failed job. Script failures need
exact host/parent OOM evidence, including job ID, runner ID and timestamps. Explicit native
runner system, scheduler and API failure reasons do not need fabricated GitHub-style evidence. Ambiguous stuck/timeout failures remain refused.
The GitHub retry path and its existing assertions remain unchanged.

Initial same-head CI had a real Security failure unrelated to runner behavior:
Vite 6.4.5 in the universal example had critical GHSA-p4f5-76q4-ffq7. The evidence
excerpt is `initial-ci-failure.txt`. Updating the existing compatible lock to
6.4.6 removes that advisory. Moderate audit findings remain reported under the
repository's existing high-severity PR threshold.

## Feature and adapter inventory

| Public behavior | GitHub implementation / audit | GitLab implementation / verification |
| --- | --- | --- |
| Config, Links Notation, capacity, render, Terraform and proposals | Existing shared APIs preserved | Shared APIs; `hive-infrastructure`, new parity/render tests and example capacity probes |
| Private repository/project and organization/group restrictions | PAT/App/gh and scoped runner groups unchanged | Auth token verification, project lock or exact private group project enumeration; existing infrastructure tests |
| Runner create/list/tag APIs and CLI | Existing GitHub group/label commands unchanged | API tag arrays and create/tag CLI support; new CLI regression |
| Self-managed origin, egress, CA | Existing GitHub cloud boundary retained | Existing HTTPS origin and CA paths also used by persistent adapter; existing fixtures |
| Fleet process / Kubernetes / privileged jobs | ARC process, Kubernetes novolume, DinD unchanged | Native Kubernetes job pods execute fleet process scripts with the same tokenless/resource policies; DinD retained; persistent shell runs trusted host processes. Process regression and official chart render |
| Fixed CPU/RAM/disk/GPU sizing | Existing sizing and resource policies | Kubernetes job limits/requests, tokenless pod patch and GPU patch retained; new class CPU-limit test |
| Classes, priorities, warm policy and packing | ARC class assertions retained | Per-class identity/release/Secret, requests, non-preempting priority, MostAllocated scheduler; new class fixture |
| Labels, subsets, overlaps and host placement | Existing case-insensitive behavior/default labels retained | Exact tags, no implicit defaults, distinct per-host identity and node selector; class/placement tests |
| k3s inventory deployment, join and reset | Existing native Ansible k3s behavior | Same cluster setup; GitLab deployed once from server after join; new deploy-order test |
| Persistent Linux, pinning and idle-only updates | Existing slot lifecycle tests preserved | New official binary adapter, checksum inputs, idempotence, busy update, decrease and count-zero fixtures |
| Trusted host Docker and job services | Existing wrapper and PostgreSQL CI probe | Native Docker executor, node pinning, per-job network, build/service cgroup parent, job caps; config fixtures |
| Shared host budget | Existing live systemd probe unchanged | Persistent service slice plus build/service Docker cgroup parent; config and native fixtures |
| Memory, OOM metrics and orphan cleanup | Workspace lock/UUID behavior preserved | Native-label adapter, aggregate samples, safe cleanup refusals; Python fixtures |
| Bounded retries and ordinary failure refusal | Existing evidence and superseding run tests | Pipeline history, max two retries, replacement guard, exact OOM evidence; new retry fixtures |
| Providers, autoscale, reserves and drain | Existing reconciler/provider tests | Shared reconciler; chart preStop SIGQUIT and unfinished manager/job inspection retained |
| Local ephemeral registration and revocation | Existing GitHub JIT adapter | Existing per-lease private runner adapter now uses exact tags; local provider fixtures |
| Linux Docker, Swarm, kind, Minikube, k3s | Existing isolated local backends | Same backends, native GitLab one-shot worker entrypoint; hosted containment CI covers substrate |
| Native macOS/Windows local contract | Existing template/probe contract, no claims of live GitHub registration | Same contract with official GitLab one-shot runner; private live execution still unverified |
| Pooled and fixed-share local admission | Existing CPU/RAM/disk measurement and claim tests | Same controller strategies; no new claim that direct ARC/persistent listeners use this queue |
| Paid accounts, profiles, wholesale and Stripe | Existing ledger/settlement/quote tests | Existing durable Jobs API, private webhook validation and billing tests; class IDs accepted for private tracking. Paid pools continue refusing classes/host Docker on both platforms; GitLab paid profiles require a single runner identity |
| UI, API clients, metrics and migration | Existing platform-neutral portal and account client | Existing GitLab resource quotes, settlement and signed webhooks; no visual changes |
| Type declarations and packaged assets | Existing public APIs preserved | Binding and persistent fields, GitLab API methods and every included native asset shipped; render fixture and tarball check |

No production Rust port or Rust CI template is introduced. Existing standalone
JavaScript CI remains in place. Native adapters are explicitly listed here;
protocol-specific adapters are not represented as a transpiled implementation.

## Existing components and online research

Retrieved official documentation on 2026-12-17 with authenticated `gh` for GitHub
metadata and HTTPS downloads for public docs. Search/browser tools were attempted
but unavailable in this container; official pages were fetched directly. Bounded
excerpts and original HTML hashes are in `research/`; the extractor is
`experiments/issue22-research.py`. No host/user location was queried.

- [Official GitLab Runner executors](https://docs.gitlab.com/runner/executors/)
  provide shell, Docker and Kubernetes behavior. Reuse them rather than
  implementing a CI protocol, artifact transfer, service networking or job shell.
- [Kubernetes executor configuration](https://docs.gitlab.com/runner/executors/kubernetes/)
  documents separate CPU requests/limits, priorities, scheduler selection and
  advanced pod specs. Those fields map class policies to the native executor.
- [Runner API](https://docs.gitlab.com/api/runners/) supports modern runner
  creation/authentication and manager verification. Registration tokens are not
  reintroduced. Tags belong to the server-side runner identity.
- [CI YAML tags](https://docs.gitlab.com/ci/yaml/#tags) explicitly require case
  sensitivity. [GitHub runner labels](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/using-labels-with-self-hosted-runners)
  use different matching rules; one global normalization cannot serve both.
- [Official GitLab chart](https://gitlab.com/gitlab-org/charts/gitlab-runner)
  already supports deployment labels, per-release full names, extra mounts and
  pod security settings. The pinned 0.95.0 deployment template is preserved in
  `research/gitlab-chart-deployment.yaml`; it confirms selectors and socket mounts. Upstream license notices accompany copied chart/runner excerpts.
- [Runner Docker implementation](https://github.com/gitlabhq/gitlab-runner/blob/v18.6.1/executors/docker/docker.go)
  and [native labels](https://github.com/gitlabhq/gitlab-runner/blob/v18.6.1/executors/docker/internal/labels/labels.go)
  establish service labels, configuration label expansion, and separate service
  cgroup parents. The revision is in `gitlab-runner-revision.json` and the small
  label source excerpt is preserved with upstream provenance.
- [GitBeaker](https://github.com/jdalrymple/gitbeaker) is an existing full GitLab
  API library (metadata in `gitbeaker.json`). It would add another runtime/client
  surface. The existing bounded `httpClient` supplies pagination, errors, signal
  cancellation and injected fetch tests for this small API set, so keep it.
- [Actions Runner Controller](https://github.com/actions/actions-runner-controller)
  remains GitHub's official fleet adapter. GitLab's official chart offers the
  equivalent native executor path without changing existing GitHub behavior.

Rejected approaches: simply lifting platform guards; copying GitHub registrations
or implicit labels into GitLab; sharing one retagged identity among classes;
using Docker PATH interception for GitLab's direct Engine API; killing a busy
manager to meet the operator wait deadline; retrying all script failures.

## Execution plan and verification

1. Read complete issue/review context and recent merged feature PRs; inventory
   shared and platform-specific contracts. Done.
2. Draft all JavaScript behavior and explicit native adapters; preserve original
   positive acceptance assertions and replace only obsolete unsupported-GitLab
   assertions. Done.
3. Run focused regressions and host fixtures; check render, example configs,
   Ansible syntax, lint, formatting, duplication, package contents and secrets.
   Passed focused checks, ten official chart renders and native TOML parsing, both Ansible syntax checks, lint, formatting and duplication. `verification.txt` preserves the bounded summary; full development logs remain in `/tmp/issue22-*.log`.
4. Commit the complete batch, validate that exact candidate, inspect the whole
   diff, and push only `issue-22-35fb953998cf`. Await all same-SHA CI conclusions
   and fix all failures together. Initial batch `b0d6f19` pushed; all ten
   same-revision workflows collected. Eight passed; both runtime workflows
   exposed the same package-file expectation missing the new GitLab guide.
   The expectation now retains every existing entry and adds the guide.
   Final candidate hosted verification is recorded in the PR.
5. Update PR title/body, retain `Fixes #22`, inspect new review findings and mark
   ready after implementation checks. Keep live acceptance explicitly unfinished
   and the PR unmerged. Title/body updated and marked ready; final candidate
   review-app observation and hosted results are recorded in the PR.

Both failed runtime logs were preserved locally in `ci-logs/` before the next
batch. [Push run](https://github.com/link-assistant/hive-runners/actions/runs/50056523404)
reported the assertion at log lines 5264 (Node), 7120 (Bun) and 9863 (Deno).
The [ready run](https://github.com/link-assistant/hive-runners/actions/runs/50056597344)
confirmed the same sole failing test at lines 7557 (Deno), 9844 (Node) and 11702
(Bun). The unchanged test reproduced locally before the expectation update.

Reproduce the original missing-feature failure with a GitLab `classes` pool,
`cluster.kind k3s`, a persistent GitLab pool or private host Docker configuration:
the baseline rejects these platform combinations. The new tests exercise the
accepted configurations, generated resources, secrets and refusal boundaries.
Run `node --test --test-timeout=30000 tests/hive-gitlab-*.test.js` and
`python3 -B experiments/local-workers/gitlab-operations-test.py` for regression
coverage. Existing GitHub acceptance stays in `hive-classes`, `hive-host-operations`,
`hive-local`, `hive-infrastructure` and `hive-control` suites. CI runs all tests
across Node, Bun and Deno plus the existing live Linux containment probes.

### Unfinished external acceptance

The workspace has GitHub PR access but no configured `HIVE_GITLAB_TOKEN`, runner
credentials, authorized private GitLab test project/group, SSH test inventory or
GPU/native test hosts. No external runner registration, paid host purchase,
production deployment or credential creation was attempted. Fixtures and chart
rendering do not establish live registration or job execution.

Still required: private project and group creation/registration and tag routing;
actual job/helper/service execution on Minikube and k3s; apply/reapply with stable
manager identity; live update/count reduction during work; observed SIGQUIT drain
and orphan cleanup; host slice membership, sampled memory and parent OOM retry;
GPU jobs; private GitHub and GitLab end-to-end jobs on native macOS/Windows.
These are blocked on authorized external scopes and hosts, and remain unfinished.
This document and PR must not present them as passing or treat green CI as their
replacement.

## Follow-up audit on 2026-12-18

The [new review request](follow-up.json) expanded the scope. The [delivery ledger](delivery.md) maps all 16 closed issues and five merged PRs through #21, the current issue and the new feedback. The full descriptions and historical acceptance decisions are in [history.jsonl](history.jsonl) and [PR 2 feedback](pr2-feedback.jsonl). The first review cycle and the initial CI evidence above are historical.

The [competitor survey](../../../../../../docs/case-studies/issue-1/competitors.md) adds CircleCI, Azure and Google managed pools. The [source inventory](research/refresh.txt) preserves the URLs and digests. RunsOn and ARC motivated measuring waiting time separately from execution. The [GitLab Jobs API](https://docs.gitlab.com/api/jobs/) provides queued duration. The [rate limit documentation](https://docs.gitlab.com/administration/settings/user_and_ip_rate_limits/) describes request budgets. Self-managed servers may omit these headers, so the GitLab quota probe is opt-in. The ledger records completion counters atomically with settlement. Aggregation by configured pool bounds metric cardinality and keeps private job names out of labels.

### Reproduced defects

- With a primary GitHub label plus an unsupported label, the former webhook filter admitted an incompatible job. It also missed aliases and classes. Two ARC names with a common prefix could charge the shorter name. Tests now check subsets, host, priority, secret and the full ARC scale-set name. GitLab uses exact tags and the server's runner ID.
- With a low pooled threshold reading but a missing or exhausted physical scope, placement ignored the scope. Both modes now apply physical budgets before reserving work. GitLab weights preserve case. API rules use the highest usage fraction per platform.
- Changing a GitLab failure reason between listing and retry allowed a stale write. Revalidate eligibility, current attempt and retry count before posting.
- Splitting three slots over two hosts could allocate four. Both providers now preserve the exact ceiling and use inventory order. A reordered binding map cannot move the remainder.
- Linux truncates versioned executable names. Cleanup now recognizes a versioned manager and retains its resources. Drain timeout preserves credentials. Count zero removes stale credentials even after a missing unit file.
- The initial moderate semver advisories are resolved in the updated npm and Deno dependency graphs. The three npm projects each reported zero advisories.

### Independent prerequisites

On main revision a1038e8, [Security](https://github.com/link-assistant/hive-runners/actions/runs/49114362985) lines 154–155 reported refused dependency comparison. [Example app](https://github.com/link-assistant/hive-runners/actions/runs/49114362996) line 150 reported unavailable Pages. [Checks and release](https://github.com/link-assistant/hive-runners/actions/runs/49114363084) lines 152 and 158–160 reported a 404 for the npm OIDC exchange. The registry now lists 0.11.31. Repository secret names did not include NPM_TOKEN. No successful OIDC-only publication, release tag or private job was established. The ledger lists the precise remaining acceptance runs. Neither fixtures nor a successful PR gate can discharge them.
