# Dependency review for [issue 35](https://github.com/link-assistant/hive-runners/issues/35) and [PR 36](https://github.com/link-assistant/hive-runners/pull/36)

Snapshot taken December 26, 2026. The issue has one CI update and no sub-issues.
The comparison starts after Dependabot PRs 26–33 at 511234d. The PR conversation
recorded an interrupted install. No inline review or change request was present.

## Failure evidence and acceptance plan

| Run and downloaded log lines | Diagnosis | Repair and verification |
|---|---|---|
| [Workflows](https://github.com/link-assistant/hive-runners/actions/runs/51944048750) 1048, 1631 | The policy still mapped zizmor-action 0.6.4 after the 0.9.2 merge | Match [the shipped lock](https://github.com/zizmorcore/zizmor-action/blob/v0.9.2/support/locks/zizmor-1.33.1.txt) in both passes, the policy and reproduction tests. Run check-ci-workflows and both personas. |
| [Release](https://github.com/link-assistant/hive-runners/actions/runs/51944283635) 701–708 | Prettier 3.10 rejected whitespace in check-secrets and pr-comparison | Reformat, run npm run check and exercise all runtimes. Regenerate Deno's stale pre-Dependabot workspace even where only npm had changed. |
| Same run 370–372, 422–428 and 1610 | npm OIDC returned 404 and independent delivery evidence was missing | Repository owners must configure trusted publishing for release.yml and satisfy [the delivery evidence requirements](../../../22/pulls/23/delivery.md). Keep the main gate closed pending real evidence. |
| [Example](https://github.com/link-assistant/hive-runners/actions/runs/51944283627) 331–332, 1878 | The Pages probe could not access the site | Enable GitHub Actions as the Pages source and grant pages read access. Verify on main after authorized merge. |
| [PR example](https://github.com/link-assistant/hive-runners/actions/runs/51946675402) 395–416 and [PR lint](https://github.com/link-assistant/hive-runners/actions/runs/51946675517) 2225, 2509 | The interrupted revision 2cc188b had the old example lock and one unformatted error message. Each failure also failed its gate. | Recreate the lock, run npm ci, build with Vite and run the desktop compatibility probe with deprecations fatal. Run Prettier and ESLint. |

## Inventory and migration decisions

[Registry table](npm.csv) includes all before and after npm and Deno entries,
including platform binaries. Recreate with python3 experiments/issue35-registry.py
from the repo root. Set REGISTRY_SNAPSHOT to a JSON file to reuse a dated registry response.
By default the script queries npm anew. Rows with multiple versions list
the parent requirements. They remain separate wherever consumers request
incompatible APIs. For example cross-spawn 8 removes the default export and
sync method used by legacy callers. Do not force unrelated major versions
across these boundaries. The table records outstanding upstream constraints.

| Ecosystem or tool | Before | Stable registry target | Implementation and check |
|---|---|---|---|
| [Node](https://nodejs.org/dist/index.json) | 24 | 26.15.1 | CI, engines and Debian trixie image. Exclude Node 27 alphas. |
| npm | 11 | 12.2.3 | Release setup and lock generation. Node 26 bundles 11.21.3, the minimum bootstrap version. Test both array and name-keyed pack reports. |
| Bun / Deno | 1.x / 2.x | 1.5.0 / 2.9.10 | Pin runtime jobs, test frozen Deno resolution. |
| Secretlint / browser-commander / Playwright | 14.0.0 / 0.8.1 / 1.59.1 | 15.3.0 / 0.37.2 / 1.66.1 | Use the built-in preset and match both preview containers to the MCR index digest. |
| Python / shellcheck-py / Ruff / zizmor | 3.14.10 / 0.11.0.1 / 0.17.8 / 1.30.1 | 3.15.3 / 0.12.0.1 / 0.17.8 / 1.33.1 | Python.org and PyPI. Runtime scripts use the standard library. Run Ruff and ShellCheck, use here strings to avoid early grep termination under pipefail. |
| [Temurin](https://api.adoptium.net/v3/info/available_releases) | 21 | 27.0.1.1+4 | Use the Adoptium semver spelling in setup-java. [Gradle supports JDK 27 since 9.8](https://docs.gradle.org/current/userguide/compatibility.html). The Android source target stays at 21. |
| Gradle / Android Gradle plugin | generated | 9.9.4 / 9.5.3 | Capacitor 9.2.1 generates 9.8.2 and uses AGP 9.4.1 in its library. No checked-in Android project. Keep the supported template pair to avoid mixing plugin versions across the app and library. |
| Go | none | none | Only an archived upstream source in issue 22 evidence. No module or build. |
| [Docker Hub](https://hub.docker.com/) Alpine / DinD | 3.23 / 28.5.2 | 3.25.1 / 29.10.2 | Refresh manifest lists, controller defaults and worker fixtures. Run containment jobs. |
| Prometheus / Grafana | 3.16.0 / 13.3.1 | 3.17.0 / 13.4.1 | Compose monitoring profile. The worker base is supplied by operators and scratch has no release. |
| kind / kindest node | 0.31.0 / 1.35.0 | 0.33.0 / 1.37.0 | Use both binary checksums and the image from the [kind release](https://github.com/kubernetes-sigs/kind/releases/tag/v0.33.0). |
| minikube / k3d / k3s | 1.39.0 / 5.9.0 / 1.36.7 and 1.35.0 | 1.39.0 / 5.9.0 / 1.37.4+k3s1 | GitHub asset digests for amd64 and arm64, Docker Hub digest for k3d. |
| Helm / ARC / GitLab Runner chart | 3.21.1 / 0.15.1 / 0.95.0 | 4.3.3 / 0.15.1 / 0.96.0 | get.helm.sh checksums, ARC releases and GitLab chart index. Lint and render the chart. No chart dependencies, Terraform modules or submodules to lock. |
| GitHub CLI / lychee / actionlint | 2.103.3 / 0.24.2 / 1.7.12 | 2.108.0 / 0.24.2 / 1.7.12 | GitHub release metadata. Keep checksum enforcement. |

| GitHub Actions repository | Before | Release |
|---|---|---|
| actions/cache | 6.1.0 | 6.1.0 |
| actions/checkout | v7 and SHA | 7.0.1 |
| actions/setup-node | v7 and SHA | 7.2.0 |
| actions/setup-java | v6 | 6.3.0 |
| actions/setup-python | 7.1.0 | 7.1.0 |
| actions/dependency-review-action | v5 | 5.0.1 |
| android-actions/setup-android | 4.0.4 | 4.0.4 |
| denoland/setup-deno | 2.0.5 | 2.0.5 |
| oven-sh/setup-bun | 2.2.0 | 2.2.0 |
| peter-evans/create-pull-request | 8.1.4 | 8.1.4 |
| zizmorcore/zizmor-action | 0.9.2 | 0.9.2 |
| github/codeql-action | v4 | 4.39.7 |
| docker/build-push-action | v7 | 7.4.0 |
| docker/login-action | v4 | 4.8.0 |
| docker/metadata-action | v6 | 6.2.0 |
| docker/setup-buildx-action | v4 | 4.4.1 |

Use GitHub releases/latest for each action except CodeQL, whose latest bundle
is a separate product. Compare v4 action releases there. Preserve SHA pins in
composites and the JavaScript-first prerequisite. Verify workflow consistency,
status coverage and the strict JavaScript example before any Rust jobs.

[Capacitor 8](https://capacitorjs.com/docs/updating/8-0) and
[9](https://capacitorjs.com/docs/updating/9-0) generate native projects at build
time. The CLI now extracts with tar 8, so remove its local override. Use [node-gyp 13.2](https://github.com/nodejs/node-gyp/releases/tag/v13.2.0)
under @electron/rebuild and delete the writable stream bridge. The new Node
floor meets its engine requirements. Keep the file guard for electron-builder 26. Exercise
actual template extraction, ASAR and temp cleanup. The React entry already
uses createRoot and the [React 19 migration](https://react.dev/blog/2024/04/25/react-19-upgrade-guide)
requires no legacy rendering shim. [Vite 7](https://v7.vite.dev/guide/migration)
and [8](https://vite.dev/guide/migration) accept the existing plugin configuration.
Rolldown replaces esbuild here. Remove the obsolete script approval.
Use semver for prerelease ordering and override the vulnerable exact pin in
from-mem. Audit all three locks independently.

Track [from-mem](https://github.com/peggyjs/from-mem/issues/34),
[archive glob](https://github.com/archiverjs/archiver-utils/issues/208#issuecomment-8094263606),
[artifact extraction](https://github.com/actions/toolkit/issues/2003),
[temp cleanup](https://github.com/bruce/node-temp/issues/100),
[electron-builder](https://github.com/electron-userland/electron-builder/issues/10683#issuecomment-8094270162),
[Electron rebuild](https://github.com/electron/rebuild/issues/1339#issuecomment-8094262418),
[node-gyp](https://github.com/nodejs/node-gyp/issues/3395) and
[Capacitor](https://github.com/ionic-team/capacitor/issues/8780).
Keep weekly Dependabot updates for every listed ecosystem and manifest.
[Renovate](https://docs.renovatebot.com/) can group future updates but would
duplicate the current bot. Follow the [dependency guide](https://github.com/link-assistant/hive-mind/blob/main/docs/DEPENDENCY-UPDATE-BEST-PRACTICES.md).

## Verification record

Both sets of seven workflows passed on a8ee276, including the
[three runtime jobs](https://github.com/link-assistant/hive-runners/actions/runs/51954323288),
[Linux packaging](https://github.com/link-assistant/hive-runners/actions/runs/51954323294)
and [worker containment](https://github.com/link-assistant/hive-runners/actions/runs/51954323310).
The subsequent node-gyp change is covered by scripts/check-tar-compat.mjs
through the desktop probe. The Android build requires an opt-in dispatch.
PyPI JSON returned empty vulnerability lists for the exact Ruff, shellcheck-py
and zizmor releases above. The three npm audits reported zero vulnerabilities.
Shell and Jinja use the workflow and infrastructure tools above. CSS is
processed by Vite. No additional language-specific manifests were found.
