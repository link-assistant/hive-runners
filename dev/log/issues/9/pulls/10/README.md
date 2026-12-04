# Issue #9 investigation and work plan

Objective: complete every requirement of
[issue #9](https://github.com/link-assistant/hive-runners/issues/9) in
[PR #10](https://github.com/link-assistant/hive-runners/pull/10), preserving the
release assertions and reporting operational blockers without claiming completion.

## Plan

1. Read the issue, required sub-issues, all three PR feedback types, repository
   guidance, and recent related merged PRs. Inventory each acceptance criterion.
2. Verify registry state, available credential metadata, failed release logs, and
   the existing release implementation. Draft all justified changes together.
3. Run focused existing bootstrap tests, formatting and documentation checks on
   the candidate revision; review the full diff and push once for the batch.
4. Collect every same-revision CI failure before any follow-up batch. Check run
   timestamps and SHAs, save non-passing logs, and record errors with line numbers.
5. Address bot feedback, update the PR description, and mark the implementation
   ready for review as requested. Keep operational criteria explicitly unfinished
   if npm access is unavailable; do not merge or publish.

## Initial research (2026-12-04)

The issue has no comments or required sub-issues. PR #10 initially had no
conversation comments, inline comments, or submitted reviews. PR #4 already
implemented the bootstrap token path and the explicit main-branch preflight
failure; PR #8 is the latest merged product change. `origin/main` is an ancestor
of this branch.

The failing run is
[46062756549](https://github.com/link-assistant/hive-runners/actions/runs/46062756549),
created at `2026-11-27T20:18:42Z` for
`a0892ccfa84b7e4bb698d98c19c6e9a9ef74c84f`. Its full downloaded CLI log is preserved
in `release-46062756549.log.gz`. Uncompressed line numbers:

- 146: `NPM_TOKEN` is empty in the preflight environment.
- 152 and 158: npm has no package; the error instructs the maintainer to add a
  granular publish token with 2FA bypass, configure the publisher, and delete the
  bootstrap secret.
- 157: zero verified, one failed, zero unknown.
- 159–160: refused credential, exit status 1.

Fresh read-only observations:

- `https://registry.npmjs.org/@link-assistant%2fhive-runners` returns HTTP 404 and
  `{"error":"Not found"}`.
- `gh secret list --repo link-assistant/hive-runners` returns an empty list.
- Listing organization secret metadata returns HTTP 403 (requires organization
  administration). The repository list alone cannot rule out inherited secrets.
- `NPM_TOKEN`, `NODE_AUTH_TOKEN`, and the two Actions OIDC request variables are
  unset in this environment. `npm whoami` returns `ENEEDAUTH`.
- The npm token settings page returns HTTP 403 through the available browser;
  there is no usable npm maintainer session for creating the credential.
- GitHub repository administration is available. It cannot confer npm scope
  ownership or create an npm token without npm authentication.

The workflow already forwards the bootstrap token to preflight and both publish
jobs, requests `id-token: write`, and skips publishing preflight on pull requests.
No release code or acceptance assertion needs weakening. Pending Changesets mean
that retrying the normal release is not guaranteed to publish `0.11.31` exactly.
The runbook records this limit explicitly.

## Acceptance inventory

| Requirement                                                                      | Implementation / evidence                                                              | State                                                   |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Read all issue and PR feedback and required sub-issues                           | Separate paginated issue, sub-issue, conversation, inline comment and review API reads | Initial inventory complete; refresh before final report |
| Create a granular token for `@link-assistant` with publish access and 2FA bypass | Requires an authenticated npm scope maintainer; no npm login is available              | Blocked                                                 |
| Add `NPM_TOKEN` and recover the first release                                    | Existing workflow supports it; repository secret list is empty                         | Blocked on credential                                   |
| Publish `@link-assistant/hive-runners@0.11.31`                                   | Registry returns 404; normal release consumes pending Changesets                       | Unfinished; exact version needs live evidence           |
| Configure trusted publishing for this repository and `release.yml`               | Requires npm package administration after first publish                                | Blocked                                                 |
| Delete bootstrap secret and verify token-free publishing                         | Requires configured publisher and an authorized release                                | Blocked                                                 |
| Preserve strict main release failure and credential-free PR checks               | Existing workflow and 51 passing focused regression tests                              | Verified locally; hosted CI pending                     |
| Provide a reviewable recovery procedure                                          | `docs/npm-bootstrap.md`, linked from README                                            | Implemented                                             |

## Verification

The focused existing bootstrap suite passed all 51 tests on Node 26.13.1 with
no skips. It covers the missing-package refusal, token bootstrap fallback,
expired-token rejection, OIDC precedence, publish-job token wiring, and release
version recovery. The log is preserved in `bootstrap-tests.log.gz`.

Candidate revision checks and CI results are recorded in the PR description.
No publication, merge, or deployment has been performed. The live release
criteria remain unfinished until backed by registry and workflow evidence.

## First candidate CI investigation

Candidate `93d48fd0b2febac234a61cbba96e7cce0b921515` passed the local lint,
formatting, duplication, required documentation, version and changeset guards,
and all 51 focused tests. The hosted manual-version check passed.

The [link check](https://github.com/link-assistant/hive-runners/actions/runs/47412919609/job/145320938844)
found one error: the private repository Actions-secret settings URL in the
runbook returned 404 to anonymous link checking. The job log is preserved in
`links-47412919609.log.gz`; line 249 identifies the URL, lines 298–312 show the
archive fallback's 502, and line 408 records the final exit 1. The correction
uses the Settings navigation path instead of linking a private settings page.
No link-check assertion or exclusion was changed.

## CI repair batch (2026-12-04)

Both Security failures on the exact remote candidate `93d48fd` were collected
before changing dependencies. The full logs are preserved as
`security-47412919427.log.gz` and `security-47416817340.log.gz`. In the latter:

- 3227: artifact transport's minimatch advisory fails its audit.
- 3461–3482: the example's cross-spawn, minimatch and tar advisories fail its audit.
- 5568–5572: the root's cross-spawn and minimatch advisories fail its audit.
- 6009–6012: Pipeline Status correctly propagates the failed audit jobs.

The second link failure, `links-47416817148.log.gz`, confirms the same private
settings URL at line 249 and the final failure at line 398. The corresponding
release checks passed; these failures are not npm credential-preflight failures.

The batch updates all three npm lockfiles and the frozen Deno graph. All audits
report zero advisories, including at the scheduled moderate threshold. The
scoped tar 8 adapter preserves every inventoried archive consumer; its supported
and unsupported contracts are recorded in the example's compatibility inventory.
Existing assertions and audit severity policy remain intact.

The finite chained-symlink regression fails against tar 7.5.22 and passes against
the adapter using tar 8.1.2 (`tar-before.log.gz`, `desktop-compat.log.gz`). The
compatibility probe covers actual Capacitor extraction, builder creation and
extraction, node-gyp file and stream calls, binary bytes, filtering, completion,
malformed input, upstream read errors and refusal of unsupported options. CI's
existing desktop probe now includes this check; workflow path filters include
both new scripts. Lockfile regression tests reject the known vulnerable ranges.

Fresh registry and credential checks still show HTTP 404, an empty repository
secret list and `npm whoami` returning `ENEEDAUTH`. The original issue's live npm
bootstrap and trusted-publishing acceptance criteria remain blocked. A green PR
cannot verify those operational criteria. Candidate checks and hosted results
are recorded in the PR description after pushing this batch.
