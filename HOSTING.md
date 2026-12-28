# Hosting Gorilla Customizer

For a signed MSIX, [use the hosted customizer](https://gorilla-customizer.1dustindavis.workers.dev/). You can also [build an unsigned package locally](README.md#build-locally) without running the service.

The public Worker handles requests and downloads. Admins review branding on the second Worker. They share private R2 storage and a D1 database.

| Task | Where it runs |
|---|---|
| [Publish Worker changes](#deploy-updates-from-github) | **Test** on `main` calls **Deploy Workers** after Windows CI passes. The `cloudflare` environment can update the two Workers. Apply database migrations locally first. |
| [Build a signed package](#operations) | The Workers dispatch **Customize** for approved branding. The `production` environment authenticates to Azure using OIDC. |
| [Check production access](#verify-configuration) | Run **Verify configuration** manually on `main` after changing credentials or repository access. It doesn't sign anything. |

For a new installation, start below and keep signing paused until you’ve [verified access](#verify-configuration). For an existing deployment, see [operations](#operations), [pausing builds](#abuse-controls) and [storage cleanup](#storage-and-cleanup).

## Set up storage once

Use Node.js 24 LTS from the repo root. Enable R2 in your Cloudflare account first. Check that the account has a workers.dev subdomain. You can close the Hello World wizard without deploying it.

Create an ignored `.env.deploy` file with `CLOUDFLARE_ACCOUNT_ID=your-account-id`. Leave API tokens and keys out of the file and unset any in your shell. Sign in and set up storage from the repo root.

```sh
npm ci --ignore-scripts
npx wrangler login
node scripts/setup.mjs
```

Setup uses your Wrangler session, prints your subdomain and gives you a `D1_DATABASE_ID` line to add to `.env.deploy`. It creates or reuses the dedicated database and bucket named `gorilla-customizer`, checks bucket privacy, adds a 16-day expiration rule for `packages/` and runs pending migrations. Keep the ID after setup. With that ID set, a rerun stops if storage goes missing or the database changes. New databases start with signing paused.

The dedicated bucket needs an enabled `expire-packages` rule for the `packages/` prefix only. If an existing rule has the wrong lifetime, correct it in R2 before rerunning setup. GitHub deployments can’t change bucket settings.

Setup and local deployments ask before applying any pending migrations to the displayed database. Check the ID and answer `y` to continue. Declining stops the script before migration or publication. Storage created during setup stays in place for the next run.

Use fresh storage for a new service. If replacing an installation, drain active jobs and preserve the last signed revision per release. Migrations don’t transfer approvals or remove files from old storage.

## Connect the accounts

Replace `<subdomain>` below with the account prefix from setup. The scripts generate `wrangler.generated.jsonc` from `wrangler.jsonc` using the current account. Keep the template valid JSON. Preview URLs stay off. For a fork, change both `REPOSITORY` values in the template and choose a dedicated rate limit namespace. The [signing checks](#github-and-azure) also refer to this deployment.

1. Use `https://gorilla-customizer.<subdomain>.workers.dev` as the public origin. Register a GitHub OAuth app with this homepage and append `/callback` for the callback URL. Create a managed Turnstile widget restricted to the public hostname. Add `TURNSTILE_SITE_KEY=your-site-key` to `.env.deploy`.
2. In Cloudflare Access, restrict `gorilla-customizer-admin.<subdomain>.workers.dev` to your admin email. On the public hostname protect only `/runner/*` with a Service Auth policy for a dedicated service token. Leave GitHub sign-in public. Keep builds paused until you verify both policies.
3. Create a fine-grained GitHub token for dispatch with Actions write access on this repository only.

## First deployment

Create two temporary, ignored JSON files, `.env.user.json` and `.env.admin.json`. Each is a flat object with exactly the keys checked in its column below and string values. Restrict file access to yourself. Generate a separate 32-byte random hex value for each key ending in `_KEY` and for `RUNNER_TOKEN` (for example, run `openssl rand -hex 32` for each). Copy shared values exactly. Keep a backup in a password manager.

| Secret | User | Admin | GitHub production |
|---|:---:|:---:|:---:|
| OWNER_KEY | ✓ | | |
| SESSION_KEY | ✓ | | |
| OAUTH_CLIENT_ID | ✓ | | |
| OAUTH_CLIENT_SECRET | ✓ | | |
| TURNSTILE_SECRET | ✓ | | |
| APPROVAL_KEY | | ✓ | ✓ |
| ADMIN_EMAIL | | ✓ | |
| RUNNER_TOKEN | ✓ | | ✓ |
| DISPATCH_TOKEN | ✓ | ✓ | |

Run `node scripts/deploy.mjs --initial` locally. This sends each file to its Worker through Wrangler. Remove both temporary JSON files after success. Keep `.env.deploy` for local updates. Rotating OWNER_KEY changes account identifiers. Revoke old approvals before rotating APPROVAL_KEY.

## Deploy updates from GitHub

After the first deployment, set up a dedicated [account-owned API token](https://developers.cloudflare.com/workers/authorization/workers/). Cloudflare can scope the token to individual Workers once they exist.

1. Choose **Individual Workers** and grant **Editor** only on `gorilla-customizer` and `gorilla-customizer-admin`. Set an expiration and a reminder to rotate it. Leave all other permissions off, including account-wide Workers access, D1, R2, DNS and Access management.
2. In GitHub, create the `cloudflare` environment. Limit deployments to the `main` branch and optionally require a reviewer if you want deployments to wait for approval. Protect main and review workflow changes. If environment secrets and branch restrictions are unavailable, keep deploying locally.
3. Store `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `D1_DATABASE_ID` as secrets **only in that environment**. Keep `TURNSTILE_SITE_KEY` as an environment variable. Keep signing credentials in `production`.
4. If a change needs new SQL migrations, apply them locally **before merging**. Review the migration and run `node scripts/setup.mjs` from the reviewed checkout with your saved database ID. Keep schema changes compatible with the running Workers. CI tests migrations locally and cannot check or migrate live D1.

A push to `main` runs **Test** and calls **Deploy Workers** only after all tests pass. Pull requests and manual runs of **Test** never deploy. To retry without a new commit, select **Actions → Deploy Workers → Run workflow** on `main`. This manual path runs the Node tests and dry run without repeating the Windows install tests.

Deployments run one at a time. After the dry run, the workflow checks the current `main` commit. A stale run stops before publishing. If a new commit lands during publication, the active deployment finishes before the next one starts.

Before publishing either site, it checks both workers.dev addresses and compares each Worker's current `DB` and `FILES` bindings with the deployment settings. If they differ, check the GitHub database ID and the bindings in Cloudflare. Make intentional storage changes locally. The workflow publishes the admin site first, then the user site, and checks anonymous access. If a step fails, check which deployments completed before retrying. There is no automatic rollback.

Treat deployment access as privileged. Someone who can publish code can use the Workers’ runtime secrets and bound storage through that code. For isolation from unrelated projects, use a dedicated Cloudflare account. If Cloudflare denies a deployment, check the selected Workers and token expiration before considering any change in permissions.

## Local updates and checks

Run `npm ci --ignore-scripts` and `node scripts/deploy.mjs` from a clean, reviewed checkout of main to apply migrations and deploy both Workers locally. Run `npx wrangler login` again if your session expired. Both deployment methods keep existing Worker secrets and stop if Wrangler does not report a version ID for the expected Worker. Add schema changes as new numbered SQL files in `migrations/` and keep them compatible with both versions during rollout.

Run `node scripts/deploy.mjs --dry-run` to apply migrations locally and bundle both Workers with sample values. No login is needed. Live deployments check the public login page and anonymous denials. These checks cannot prove who is allowed in. Before enabling builds, verify admin sign-in, denial for a different account, and service token access to the runner path.

## Abuse controls

The user Worker limits bursts across `/login`, `/callback`, `/submit` and build requests to 12 requests per IP per 10 seconds per Cloudflare location. On workers.dev, use the built-in limiter and Turnstile. Check the Cloudflare upload limit against the signed package size before each release.

Both sites share a D1 budget of **250 queued builds per UTC day and 1,000 per UTC calendar month**. Each queued job counts once, including failures. These limits don’t track Azure billing or other repositories.

To change the limits, edit these values in the D1 console. This leaves the signing switch and usage history intact.

```sql
UPDATE budget SET daily=250, monthly=1000 WHERE id=1;
```

Run `UPDATE budget SET enabled=0 WHERE id=1;` to pause dispatch, job claims and the final approval check before signing. Run `UPDATE budget SET enabled=1 WHERE id=1;` after configuring signing and checking Access, or to resume. A job past its final check can still sign. For an emergency stop, disable the workflow, cancel active runs and revoke the Azure role.

## Repository protections

- Protect `main` against deletion and force pushes. Require a PR, resolved conversations and the `tests` check from GitHub Actions on an up-to-date branch. Deployment happens after merge, so leave it out of required checks. CODEOWNERS requests review but doesn’t enforce it.
- Restrict `production` and `cloudflare` to the `main` branch only, with no tags. Store each secret only in its environment. Limit write access and ruleset bypasses.
- Use read-only Actions defaults, disable PR creation and approval by Actions, require full commit SHAs for actions and require approval for fork workflows from all external contributors.
- Keep private vulnerability reporting, secret scanning, push protection, Dependabot alerts, security updates and CodeQL enabled. Keep the reporting link in [SECURITY.md](SECURITY.md) current.
- Treat Actions logs as public. Check both successful and failed runs after workflow changes. Masking changes won’t remove information from older logs.

Both Workers keep error logging available with automatic invocation logs and traces disabled. Keep request URLs, headers, account details and branding out of custom logs. Check any separate Cloudflare Access logs and exports as well.

## GitHub and Azure

Use a dedicated Azure identity for the `production` environment. Match the [GitHub OIDC claims](https://docs.github.com/en/actions/reference/security/oidc) exactly. This repository uses the following values.

| Field | Value |
|---|---|
| Issuer | `https://token.actions.githubusercontent.com` (no trailing slash) |
| Subject | `repo:1dustindavis@6790250/gorilla-customizer@1456741806:environment:production` |
| Audience | `api://AzureADTokenExchange` |

For a fork, use your own repository’s subject. Grant **Artifact Signing Certificate Profile Signer** only on the intended certificate profile. The package checks expect the official Gorilla publisher. Confirm your signing terms before offering builds.

In `production`, set `APPROVAL_KEY` and `RUNNER_TOKEN` to the same values as their respective Workers. Add these nine secrets as well.

- `RUNNER_ORIGIN` is the user site HTTPS origin without a trailing slash.
- `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are the Access service token credentials for `/runner/*` only. They grant no deployment permissions.
- `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` identify the app registration and subscription. Use the application (client) ID for login. The service principal object ID is used for role assignment.
- `ARTIFACT_SIGNING_ENDPOINT`, `ARTIFACT_SIGNING_ACCOUNT` and `ARTIFACT_SIGNING_PROFILE` select the signer.

### Verify configuration

For initial setup, keep builds paused and run **Actions → Verify configuration → Run workflow** on `main`. Use it again after rotating credentials. No inputs, local files or extra secrets are needed.

- The workflow checks all 11 production settings and the format of the two generated keys. It checks the expected public Worker origin before sending any credentials and never follows redirects.
- It probes `/runner/<random UUID>/check`. Cloudflare should block anonymous traffic. With the service token alone the Worker should return 403. With both credentials the Worker should return 404 because the job doesn't exist. This lookup works while signing is paused.
- Azure login uses the build's OIDC identity. The workflow reads the configured profile in resource group `gorilla-signing` and checks that it is active. For other deployments, update the group in `verify.yml` and the public origin in both `main.go` and `scripts/verify.mjs`, the corresponding test fixtures, and the regional endpoint in `scripts/verify.mjs`.

The check never requests a signature or changes a job. It cannot confirm that the approval key matches the admin Worker or that Azure will authorize a signature.

Once the checks pass, [enable builds](#abuse-controls) and try an invented brand. Check that the admin sees the expected pixels and GitHub username, a second account cannot download it, the installed package is correct and the Actions logs contain no branding. Repeat with an invalid input. Never enable production debug logging or publish the workspace as an artifact.

## Optional Pushover alerts

1. Apply [0002_review_alerts.sql](migrations/0002_review_alerts.sql) with the [normal migration process](#deploy-updates-from-github) before deploying the update. It adds a single row with two timestamps. Existing requests and approvals are untouched.
2. [Create a Pushover application](https://pushover.net/apps/build) named Gorilla Customizer. Use its own API token so you can rotate it separately from other alerts.
3. On the **user Worker** (`gorilla-customizer`), add `PUSHOVER_APP_TOKEN` and `PUSHOVER_USER_KEY` as encrypted secrets. Use the application's API token and your [Pushover user key](https://pushover.net/). Keep both out of GitHub, the initial deployment JSON files and the admin Worker. Leave either unset to disable alerts.

A new pending request starts a background notification. The link opens the admin dashboard through Cloudflare Access. Approvals still happen there. Edits, retries and builds of approved branding don’t trigger new alerts.

The Worker sends at most one alert per ten minutes. The existing ten-minute schedule picks up new requests during the cooldown, retries temporary failures and sends a reminder if reviews are still pending 24 hours after the last successful alert. Already pending requests can trigger an alert when you first enable notifications. A timeout can lead to a duplicate if Pushover accepted the first message. A rejected token or exhausted quota pauses attempts for a day.

To test, submit new sample branding and check the link in the alert. Reject the request after the test to avoid signing. If alerts are missing, check the Worker secrets, scheduled runs, Pushover quota and `SELECT last_sent, next_attempt FROM review_alerts` in D1 (Unix seconds). The dashboard always shows the current queue.

## Operations

- Review requests on the admin hostname. Both previews show the same submitted pixels against light and dark backgrounds. Record the short approval ID privately if you’ll need to revoke it later. Revocation removes matching saved requests and downloads. It cannot recall downloaded files. Revocation does not block future review requests.
- The runner checks the approval HMAC over the account identifier, name and pixels. It sees the branding in plaintext. Job IDs, timing and status are public on GitHub. Masking the name is a fallback. Never submit confidential artwork.
- See the [account limits](README.md#account-limits). An abandoned job fails after an hour. Retry from the site. A claimed job ID cannot be reused.
- New Gorilla releases need no customizer PR or deployment. Workers cache the public version choices for five minutes. GitHub’s latest stable release is the default. The most recently published prerelease among the 20 recent releases is offered when newer than stable. Each needs a numeric vX.Y.Z tag and a matching gorilla-X.Y.Z.msix with a SHA-256 digest.
- After claiming a job the Windows runner independently resolves the exact requested version from the official Gorilla repository. It pins the digest locally for that build, checks the download and publisher signature, and rejects unsupported package layouts. If the selected version has disappeared, retry from the approved request with a current version.
- Keep the revisions table across deployments. Each Gorilla version has up to 65,535 revisions. See [abuse controls](#abuse-controls) to pause or stop signing.

## Storage and cleanup

See [What we keep](README.md#what-we-keep) for the user-facing timelines. Both Worker deployments share these stores.

| Store | Contents and cleanup |
|---|---|
| D1 `requests` | Request and job IDs, account ID, branding fingerprint, pending GitHub username, save preference, state, version, revision and timestamps. A new version built while a download is active uses a separate unsaved request. Expired saved requests can reuse their row. Queued or building jobs time out after an hour. The timeout marks them failed and leaves the existing retention deadline in place. |
| R2 `brands/` | App name and normalized pixels keyed by request ID. Saved requests lose their expiry when queued. A blanket lifecycle rule here would delete saved branding. |
| R2 `packages/` | Signed MSIX keyed by job ID. The 16-day lifecycle rule is a backstop for orphaned files. The Worker checks the 15-day download deadline on every request. |
| D1 `approvals` | Account ID derived by HMAC from the numeric GitHub ID, branding fingerprint, HMAC proof and approval time. No automatic expiry. Revoke to remove the approval and matching requests. |
| D1 `review_alerts` | The last accepted notification time and earliest next attempt, shared across the queue. Overwritten in place. No request IDs or branding. |
| D1 `cleanup` | R2 object key and next deletion time. Uploads start with a one-hour cleanup deadline. Publishing the artwork clears that entry. Retired files stay listed until R2 confirms deletion. |
| D1 `usage` | Hashed account ID, event type and time. Deleting a request leaves usage intact. Cleanup removes events after 31 days. |
| D1 `revisions` and `budget` | Last allocated revision per Gorilla version and global limits. Keep indefinitely to prevent version reuse. Contains no account or branding data. |

The user Worker runs cleanup every 10 minutes and tries up to 15 files per run. Failed deletions wait 10 minutes before another attempt. Expired or revoked items become inaccessible through the site even if cleanup is delayed. Check scheduled runs and monitor overdue entries in `cleanup` for a growing backlog.

The production workflow removes the local branding file and MSIX at job end. Cloudflare Access logs, database recovery history, GitHub Actions logs and Azure signing records have separate retention settings. Check those settings before promising a deletion deadline. If you record approval IDs outside the service, manage those records separately.
