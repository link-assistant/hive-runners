# CI investigation for [issue 24](https://github.com/link-assistant/hive-runners/issues/24) and [PR 25](https://github.com/link-assistant/hive-runners/pull/25)

## Evidence and sequence

The issue lists eight runs. Five succeeded and three failed. Each numbered JSON file has run metadata and the corresponding gzip contains the output of `gh run view RUN --repo link-assistant/hive-runners --log`. Line numbers below refer to the decompressed files. See [annotations.jsonl](annotations.jsonl) for the error, warning and notice index. Timestamps are UTC in December 2026.

| Date and time | Run | Observation |
| --- | --- | --- |
| 04 21:57:26 | 47433559295 | Mixed-language example passed on a30671d. This is older coverage. |
| 19 13:10:27 | 50491395399 | After #23 landed on 68b32e4, Pages discovery failed at lines 150–151. Preview images were current (1443). Web and desktop builds succeeded. Status propagated pages-check (1680). |
| 19 13:10:27 | 50491395478 | All 13 local worker jobs passed. |
| 19 13:10:27 | 50491395484 | Release preflight had no token (146), attempted OIDC (152) and got 404 (158–160). Delivery also failed (169–184). Pipeline Status reported the failures at 9980–10005. |
| 19 13:10:27 | 50491395553 | Workflow checks passed. |
| 21 13:57:23 | 50816415348 | Broken Link Checker passed. |
| 21 14:50:31 | 50826656260 | Scheduled Security got Forbidden (3109–3111) for dependency comparison. Audits and CodeQL succeeded. The gate propagated the comparison failure (5595–5596). |
| 21 14:52:45 | 50827079562 | Rerun workflow passed. No evidence of a runner acquisition failure causing any of the three failures. |
| 25 18:12:46 and 18:14:06 | issue.json and pr.json | Issue opened, then draft PR. Initial comment, review and sub-issue lists were empty. |
| 25 18:14:10 | 51827512062 and 51827512083 | Draft 847967f changed only a placeholder. Several jobs skipped. Security recorded the same denial as a PR notice (166) and a moderate advisory (5328). A green draft did not prove a release was possible. |

## Diagnosis and recovery

1. **Pages**. [Repository metadata](repository.json) reports `has_pages: false` and [Pages discovery](pages.json) returned 404. Enable Pages in Settings with GitHub Actions as source, confirm `gh api repos/link-assistant/hive-runners/pages` returns the Actions build type, then verify the next authorized default-branch deployment. Keep PR builds independent. Retry transient reads only. [GitHub's API](https://docs.github.com/en/rest/pages/pages) describes a unique build version. Retain the artifact-specific identity for recovery. The failure preceded deployment, so it provides no evidence against that identity.
2. **npm**. The package exists (registry version 0.11.31). The exchange failed for the workflow identity. The response does not identify which publisher field is missing or mismatched. Configure [trusted publishing](https://docs.npmjs.com/trusted-publishers/) on @link-assistant/hive-runners for GitHub Actions, link-assistant/hive-runners, release.yml and the matching environment and direct publish permission. Recheck on an authorized run without a token. Exchange alone cannot prove permission to publish. Use `PREFLIGHT_VERBOSE=1` for status diagnostics. Never log credentials.
3. **Delivery**. The [delivery ledger](../../../22/pulls/23/delivery.md) had 14 external checks at investigation time. Preflight required 12 before release. Only 9.publisher and 19.publish can be produced by publication. Complete and record the required checks in the ledger with the specified reports. PRs validate the ledger and evidence format. Default-branch status still requires every item. No release or deployment was performed to manufacture evidence.
4. **Dependency review**. Repeating `gh api repos/link-assistant/hive-runners/dependency-graph/compare/BASE...HEAD` with commit IDs for identical, adjacent and PR revisions returned the same generic [403](graph.json) even with repository admin access. SBOM returned 404. The service refused access. The exact setting or service-side cause remains unknown. Check dependency graph enablement, organization policy and [Contents read access](https://docs.github.com/en/rest/dependency-graph/dependency-review). Repeat until the endpoint returns a valid array. If still denied, run with `DEPENDENCY_GRAPH_DEBUG=1` and contact GitHub support with the request details. A PR notice explicitly identifies unavailable access. Main fails with instructions. Malformed successful responses cannot pass as empty comparisons.
5. **Advisory**. [GHSA-2gwh-2hvc-7qgh](https://github.com/advisories/GHSA-2gwh-2hvc-7qgh) affected @actions/glob 0.7.0 with no compatible patched version in the audit. The historical main audits predated the observed warning. Compare [before](artifact-transport-before.json) and [after](artifact-transport-after.json). Use pinned [minimatch](https://github.com/isaacs/minimatch) with [Node filesystem traversal](https://nodejs.org/api/fs.html) to retain archive layout, exclusions, hidden-file rules and symlink handling. Audit all three locks before release, including when publisher checks fail.

## Requirements and regression coverage

| Request or risk | Plan implemented in this PR | Verification |
| --- | --- | --- |
| Examine every listed run, including successes | Keep all eight logs plus the two draft logs, metadata and annotations. Separate primary failures from status propagation. | Inspect the lines above with gzip -dc and sed. Compare with the PR checks on the implementation SHA. |
| Eliminate false passes and false failures in job handling | Reject missing, malformed and empty job evidence, cover seven gates, retain cancellation policy. Verify acquisition annotations and independent errors before rerunning. | Pipeline status, workflow policy, coverage and rerun tests |
| Check release and deployment evidence | Reject invalid explicit modes, verify both Docker tags, distinguish cleanup from write failures, validate archive and package reports, verify public GitHub releases and parentage on recovery. Avoid repeating uncertain writes. | Credential, Pages, artifact, tarball and release fixture tests |
| Keep security results meaningful | Validate graph schema, audit the release revision, inspect CodeQL logs and correlate hosted analysis by SARIF ID and revision where upload is supported. Keep local checks for forks and Dependabot. Scan compressed evidence even for documentation changes. | Graph fixtures, CodeQL fixtures, secret scanning, lock audits and hosted Security |
| Avoid misleading link and infrastructure failures | Recheck exact URLs with GET, retain duplicate handling, avoid dismissing fragment errors. Bound install retries and share compatible downloads. | Link, install, reliability and timeout tests |
| Compare entire trees, reuse applicable behavior across languages and report shared faults | Inventory every path, adapt JS scripts and Python tooling, inspect Go workflow policy and file upstream reproductions. | Pinned comparison and reports below |
| Follow the referenced practices in one PR | Keep changeset, tests, evidence and workflow changes together. Require external actions only where they are actually needed. | Local checks and PR workflows, then separate authorized main verification |

### Full tree comparison

From the repository root run `python3 experiments/issue24-compare.py JS_CHECKOUT PYTHON_CHECKOUT GO_CHECKOUT` with the pinned commits available. [trees.jsonl.gz](trees.jsonl.gz) records file mode and Git object for the union of paths including tests, scripts and dotfiles. Null means absent. The comparison excludes this evidence directory from its own input. [comparison.json](comparison.json) includes both original (784 files) and revised counts. Identity measures bytes and mode. Different paths also need a functional comparison.

| Template snapshot | All files identical / different / template only / local only after changes | .github and scripts in the same order |
| --- | --- | --- |
| [JavaScript](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/tree/72a3856ce59b7c71ffcc7a791da47fc5e707deaa) | 491 / 79 / 10 / 231 | 77 / 25 / 3 / 8 |
| [Python](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/tree/d22a817e26884b15314a2244057d44caa358c09f) | 2 / 22 / 331 / 777 | 0 / 17 / 45 / 93 |
| [Go](https://github.com/link-foundation/go-ai-driven-development-pipeline-template/tree/2f3d80425b8dd850b84f365db2bf5c8fd629742d) | 1 / 16 / 26 / 784 | 0 / 11 / 19 / 99 |

- JavaScript is the package and release target. Identical pipeline files increased from 59 to 77. Preserve worker isolation, delivery checks, package-specific tests and example builds. Integrate lock audit into Security and release preflight. Omit the duplicate audit workflow, accepted-findings file and scope reduction script to keep full coverage.
- Python scripts get Ruff error checks and a Python CodeQL analysis. There is no Python distribution to publish. The sole Go source is archived research under dev/log/issues/22. There is no Go module. Apply shared workflow and gate lessons without adding unrelated release systems. Keep ShellCheck, image, web, documentation and worker checks. The mixed-language example remains opt-in. No Rust pipeline or port was added.
- [Best practices](https://github.com/link-assistant/hive-mind/blob/main/docs/CI-CD-BEST-PRACTICES.md) reviewed at blob e60a560ebc549052454b552c0737baa093216922. Sections 1–5 map to change detection, line limits, formatting, lint and early validation. Sections 6–10 map to changesets, merge-result checks, hooks, release automation and concurrency. Sections 11–15 map to secret scanning, required docs and links, native architecture jobs, workflow lint and lock audits. Sections 16–17 map to credential preflight and distinguishing external availability from missing or invalid evidence.

### Upstream checks

The report JSON files record [JavaScript #385](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/385), [Python #222](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/issues/222) and [Go #36](https://github.com/link-foundation/go-ai-driven-development-pipeline-template/issues/36). The first two accepted a misspelled preflight mode. The third could hide an independent gate failure during retry classification. The reports include reproductions, workarounds and suggested fixes.

See the recent issue snapshots and existing-reports.jsonl.gz for previous reports. These include JS #379 (glob), #384 (empty needs), #372 (graph), #328 (audit), #323 (publisher), #378 (runner), #381 (links), #383 (CodeQL), Python #221, #210 and #220, and Go #23. Avoid duplicate reports. JS #377 concerns a different possible Pages 404. No service bug is established by the local access denials.

### First implementation verification

At 18:39:13 UTC on December 25, synchronization and ready-for-review produced [14 runs](first-batch.json) for fe8cfd9. The corresponding logs are included here. Both Security runs verified all three hosted analyses. The previous advisory disappeared. Dependency comparison remained unavailable (51830594828 line 166). The other five workflow pairs outside Checks and release also succeeded.

Two Checks and release runs failed the same four tests on Node, Bun and Deno. The status gates propagated the failures (51830595015 line 11156 and 51830595234 line 13405). Reproduce on fe8cfd9 with `node --test tests/{action-versions,artifact-transport,release-notes-integration}.test.js`. The initial focused suite missed these integration contracts.

| Lines in 51830595015 / 51830595234 | Cause and correction |
| --- | --- |
| 3587, 3604 / 5832, 5849 | Two release formatter cases failed because the offline command-stream stub returned child_process status without the library's code field. Return both and keep checking the exact JSON and Markdown output. |
| 4073 / 6318 | Artifact discovery followed valid links and skipped broken ones implicitly. Restore explicit options at the call site and exercise both settings in the archive smoke test. |
| 5113 / 7358 | Link cache actions used v5 while the root cache used a v6.1.0 revision. Pin both restore/save pairs to the same commit and check that exact pin and the main-only write policy. |

The next revision includes these fixes together. Final hosted checks are linked in the PR to avoid changing the revision they verify.

### Second implementation verification

The [seven runs](second-batch.json) at 18:46:50 UTC on 7c721cc passed, including the full Node, Bun and Deno suites. A second pass over plain console diagnostics found a warning outside the Actions annotations. Workflows run 51831520082 line 297 and the two first-batch Workflows runs logged `WARNING: Skipping setuptools as it is not installed.` when creating isolated pipx storage. The same message appears in the pinned JavaScript template (50528201580 line 892).

The runner's pipx tried to uninstall an absent package on fresh Python environments. [pipx #2068](https://github.com/pypa/pipx/issues/2068) and [JS #375](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/375) already document the cause and reproduction. Use a fresh job-local venv as in the ShellCheck job, install the same pinned zizmor directly and keep the token, configuration, thresholds and repository-wide audit. Split the existing 360-second budget between installation and audit. The regression in tests/pipeline-recovery.test.js verifies the isolated executable and propagates exit 13 from the auditor. Verify on the next clean hosted runner by inspecting the complete log as well as annotations.

### Follow-up on metadata-only updates and the two failed checks

[Review feedback](https://github.com/link-assistant/hive-runners/pull/25#issuecomment-8074358348) identified 847967f (generated placeholder), fc5fcee (three session files) and b06332d (placeholder removal). GitHub applies PR path filters to the cumulative change, which can include earlier code. Comparing just the latest commit could hide untested changes. Replaying each parent-to-tip diff with `changes` from scripts/ci-inputs.mjs found zero substantive records. Against 68b32e4, the 151 substantive records at 28839f7 stayed identical through fc5fcee, b06332d and 4f5d94a.

All seven workflows plan before running suites. A PR containing only these generated files needs no prior run. A synchronization on a PR containing code needs a green workflow with an identical merged input digest, PR number, base and draft state. The planner follows consecutive skipped metadata updates. Missing, stale, failed or pending proof keeps checks enabled. Historical runs predate that digest. The tests simulate the GitHub evidence with real Git trees and mocked API responses. On main a prior green first-parent push can widen the detection and dependency comparison range. Scheduled and manual runs retain normal verification.

The pinned Python and Go detectors both printed `any-code-changed=true` on 68b32e4...847967f. See [Python #223](https://github.com/link-foundation/python-ai-driven-development-pipeline-template/issues/223) and [Go #37](https://github.com/link-foundation/go-ai-driven-development-pipeline-template/issues/37). The JS detector already checks marker contents and modes. [JS #335](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/335) documents the risk of skipping untested merges.

The interrupted draft at 5dcee2f failed [Checks and release](https://github.com/link-assistant/hive-runners/actions/runs/51836172770). Lines 2304–2328 show 21 missing braces and two warnings about complexity and function length. Lines 2606–2609 show Pipeline Status reporting lint and the skipped required tests. Split the planner and fixtures into smaller functions, scope Actions read access to the planning job, and keep the existing policy assertions. Reproduce with `npm run check` and `node --test tests/{ci-scope,workflow-permissions,detect-code-changes,security-workflow}.test.js`. Added regressions for removing the last placeholder, keeping a failed push in scope and recognizing substantive .gitkeep contents.

Dependency comparison subsequently recovered. [Security on 5dcee2f](https://github.com/link-assistant/hive-runners/actions/runs/51836172808) confirms access (line 357) and successful review (7170, 7179, 7186–7195). The comparison endpoint also returned three entries for main versus that PR revision. [Recorded evidence](../../../22/pulls/23/evidence/3.graph.json) leaves 13 external requirements on main and 11 before publication. Pages discovery still returns 404. Verification of Pages deployment, the npm publisher and live infrastructure remains outside the PR checks.

### Verification of the planner against hosted results

[All fourteen runs](metadata-batch.json) for 686aa5f succeeded. The push and ready events shared the timestamp 21:17:07 UTC. The Actions API returned [link checker run 64](https://github.com/link-assistant/hive-runners/actions/runs/51849278589) before [run 65](https://github.com/link-assistant/hive-runners/actions/runs/51849279695). The draft digest started with ebb3265a and the ready digest with 6c38a992. Replaying a marker addition with the real jobs in that order unnecessarily selected checks. Use descending workflow run numbers to identify the latest result, including newer failures. The new test failed on the original logic. Replaying the marker with the fix and the hosted history skipped all seven suites.

[Checks and release](https://github.com/link-assistant/hive-runners/actions/runs/51849279872) had no error annotations. Lines 7263–7268 nevertheless printed six simulated Docker registry errors ahead of the successful fallback tests. Reproduced on Node with `node --test tests/setup-buildx-resilient.test.js`. The mock command's stderr was forwarded to the console. Capture both streams and assert the expected diagnostics in each scenario. Production logging stays unchanged. The JS template contains the identical test and action. See [JS #386](https://github.com/link-foundation/js-ai-driven-development-pipeline-template/issues/386).
