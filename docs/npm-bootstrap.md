# First npm publication

The 2026-12-18 registry check found version `0.11.31`. For an existing package, skip bootstrap and verify the trusted publisher and token removal below. A registry lookup alone cannot confirm a successful token-free publish.

Use this runbook when Release Preflight reports that npm has no package
`@link-assistant/hive-runners`. The existing workflow already accepts the
`NPM_TOKEN` bootstrap secret; changing the workflow cannot supply the missing npm
account permissions. Keep the preflight failure until a publish path is available.

## Create the bootstrap credential

An npm maintainer with permission to create packages in `@link-assistant` must
create a short-lived granular token in their
[npm token settings](https://www.npmjs.com/settings/konard/tokens).
Under **Packages and scopes**, grant **Read and write (publish and stage)** for
the `@link-assistant` scope, including the new package, and enable **Bypass
two-factor authentication**. Granting access under **Organizations** alone does
not grant package publication rights. See
[npm's token instructions](https://docs.npmjs.com/creating-and-viewing-access-tokens/).

Add the token as `NPM_TOKEN` in the repository's **Settings → Secrets and
variables → Actions**, or use the CLI's hidden interactive prompt:

```sh
gh secret set NPM_TOKEN --repo link-assistant/hive-runners
```

Do not put the value in a command argument, Git commit, issue, PR, or log.
An organization secret is also supported if its repository policy includes
`link-assistant/hive-runners`. The workflow passes the secret to preflight and
both publishing jobs. A successful token authentication probe does not establish
publish scope or 2FA bypass; only the publish verifies those permissions.

## Recover the release

With release authorization, inspect the failed run's revision and current `main`
before rerunning it:

```sh
gh run view 46062756549 --repo link-assistant/hive-runners \
  --json headSha,createdAt,conclusion
git fetch origin main
git rev-parse origin/main
```

For issue #9, that run tested `a0892ccfa84b7e4bb698d98c19c6e9a9ef74c84f`.
If the run still represents the intended release candidate, rerun the failed jobs
and watch the result:

```sh
gh run rerun 46062756549 --failed --repo link-assistant/hive-runners
gh run watch 46062756549 --exit-status --repo link-assistant/hive-runners
```

The normal release path consumes pending Changesets before publishing. There are
pending fragments at the issue's revision, so a rerun is **not a promise to publish
exactly `0.11.31`**. Check the Release job's `published_version` and verify that
exact version on the registry:

```sh
npm view @link-assistant/hive-runners@VERSION version dist.integrity \
  --registry=https://registry.npmjs.org
```

Replace `VERSION` with the reported version. A green PR check is not publication
evidence. Do not select **Instant release** just to retry: that path bumps the
version again. If `0.11.31` specifically must be the first publication, a maintainer
must arrange an authorized publish of that reviewed version before resuming the
normal release path; leave that requirement open until the registry contains it.

## Configure and verify OIDC

After the package exists, configure its
[trusted publisher](https://www.npmjs.com/package/@link-assistant/hive-runners/access)
with GitHub owner `link-assistant`, repository `hive-runners`, workflow filename
`release.yml`, and permission for direct `npm publish`. Leave the environment
field empty because these publishing jobs do not declare a GitHub environment.
From an authenticated npm maintainer session with a CLI supporting `npm trust`,
the equivalent command is:

```sh
npm trust github @link-assistant/hive-runners \
  --file release.yml --repo link-assistant/hive-runners \
  --allow-publish --allow-stage-publish -y
```

Remove the repository secret once the publisher is configured:

```sh
gh secret delete NPM_TOKEN --repo link-assistant/hive-runners
gh secret list --repo link-assistant/hive-runners
```

If an organization supplied it, remove this repository's access to that secret
or have the organization administrator remove it. With release authorization,
rerun the main release workflow without the token. Require the **Release
Preflight** log to report `npm OIDC package exchange verified`; token
authentication success is insufficient. A rerun that skips publishing an already
published version proves the exchange, but does not prove a new OIDC publication.
Verify the next authorized new version on npm and its Release job before marking
the OIDC publication criterion complete.

Revoke the unused bootstrap token in the maintainer's npm account; deleting the
GitHub secret alone does not revoke it. See
[npm's trusted publishing instructions](https://docs.npmjs.com/trusted-publishers/)
for runner requirements and publisher expiry. A newly configured publisher must
complete its first successful publication within npm's two-day validation window.

## Completion evidence

Record the exact version, workflow revision, run URL, and result for each step:

- The first publish succeeds and the exact required version resolves on npm.
- The trusted publisher matches `link-assistant/hive-runners` and `release.yml`.
- The bootstrap secret is absent from every source available to the workflow.
- A token-free preflight verifies the OIDC exchange.
- A new version is published with OIDC and resolves on npm.
- The bootstrap token is revoked.

Missing npm maintainer access blocks these operational steps. Documentation and
offline fixture tests do not complete them.
