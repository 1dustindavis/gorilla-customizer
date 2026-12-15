# Hosting

Deploy the same Worker twice. The user site handles submissions and downloads. The admin site has the approval key. Both use one private R2 bucket and D1 database. Neither site gets Azure credentials.

## Cloudflare

1. Create a private bucket and database. Use Wrangler 4.173 or later from the repo root.

   ```sh
   cp wrangler.jsonc wrangler.local.jsonc
   wrangler d1 create gorilla-customizer
   wrangler r2 bucket create gorilla-customizer
   ```

2. Replace both database ID placeholders in the local copy. Set both repository names if hosting a fork. Set `PUBLIC_ORIGIN` to the user site’s HTTPS origin without a trailing slash. Create a managed Turnstile widget restricted to that hostname and set `TURNSTILE_SITE_KEY`. Use a dedicated rate limit namespace ID. Start with a fresh D1 database and R2 bucket.

   If you tested an earlier prototype, pause submissions and dispatch, then finish or cancel active jobs before stopping both old Workers. The schema does not migrate old approvals or find abandoned uploads in an existing bucket. Carry over the last revision per release before enabling builds. Ask testers to resubmit branding for review. Retire the old storage according to your retention policy.

   ```sh
   wrangler d1 execute gorilla-customizer --config wrangler.local.jsonc --remote --file web/schema.sql
   wrangler deploy --config wrangler.local.jsonc --env=""
   wrangler deploy --config wrangler.local.jsonc --env admin
   ```

3. Set Worker secrets in the dashboard. Generate distinct random values of at least 32 bytes for the keys and bearer token, encoded as hex. Copy the exact strings between the indicated locations.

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

   Register a dedicated GitHub OAuth app with the user origin and callback URL `https://<user-host>/callback`. Use its credentials only for sign-in. The Worker checks state, exchanges the code using PKCE and reads the GitHub profile. Rotate SESSION_KEY to invalidate all browser sessions.

   Use a fine-grained GitHub token scoped to this repository with Actions write for dispatch. Protect it like a deployment credential. Rotating OWNER_KEY changes account identifiers. Rotating APPROVAL_KEY invalidates existing proofs, so revoke old approvals before rotating.

4. Keep the user site public for GitHub sign-in. Protect the separate admin hostname with Cloudflare Access restricted to ADMIN_EMAIL. Add an Access Service Auth application for the user hostname’s `/runner/*` path allowing only a dedicated Access service token. Leave preview URLs, workers.dev and public bucket access disabled. Use direct Worker routes so the handler receives the Access identity.
5. Set an R2 lifecycle rule for `packages/` to delete abandoned uploads after two days. The app stops downloads after 24 hours and sweeps every ten minutes. Check your Cloudflare upload limit against the signed package size before each release.

## Abuse controls

The user Worker limits bursts across `/login`, `/callback` and `/submit` to 12 requests per IP per 10 seconds per Cloudflare location. For an additional filter before the Worker, set a WAF rate limiting rule on the user hostname and exact path `/submit` only. Start with 10 requests per IP per 10 seconds and block for 10 seconds. A new submission can use two requests. Keep challenges off the OAuth callback and runner endpoints. Leave zone-wide Bot Fight Mode off.

Both sites share a D1 budget of **250 queued builds per UTC day and 1,000 per UTC calendar month**. Each queued job counts once, including failures. These limits don’t track Azure billing or other repositories.

To change the limits, edit these values in the D1 console. This leaves the signing switch and usage history intact.

```sql
UPDATE budget SET daily=250, monthly=1000 WHERE id=1;
```

Run `UPDATE budget SET enabled=0 WHERE id=1;` to pause dispatch, job claims and the final approval check before signing. Use `enabled=1` to resume. A job past its final check can still sign. For an emergency stop, disable the workflow, cancel active runs and revoke the Azure role.

## GitHub and Azure

Protect main, review changes to the workflows and signing code, and restrict the production environment to main. Keep a required reviewer during rollout. Configure a dedicated Azure identity with GitHub OIDC subject `repo:1dustindavis/gorilla-customizer:environment:production` and only the Certificate Profile Signer role on the intended profile. This implementation expects the official Gorilla publisher. Confirm your signing terms before making the service available.

In the production environment set the two shared secrets above and the following secrets.

- `RUNNER_ORIGIN` is the user site HTTPS origin without a trailing slash.
- `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are the Access service token credentials.
- `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` select the federated identity.
- `ARTIFACT_SIGNING_ENDPOINT`, `ARTIFACT_SIGNING_ACCOUNT` and `ARTIFACT_SIGNING_PROFILE` select the signer.

Before accepting submissions, try an invented brand. Check that the admin sees the expected pixels and GitHub username, a second account cannot download it, the installed package is correct and the Actions logs contain no branding. Repeat with an invalid input. Never enable production debug logging or publish the workspace as an artifact.

## Operations

- Review requests on the admin hostname. Record the short approval ID privately if you’ll need to revoke it later. Revocation removes matching saved requests and downloads. It cannot recall downloaded files. Revocation does not block future review requests.
- The runner checks the approval HMAC over the account identifier, name and pixels. It sees the branding in plaintext. Job IDs, timing and status can be public. Masking the name is a fallback. Never submit confidential artwork.
- See the [account limits](README.md#request-a-build). An abandoned job fails after an hour. Retry from the site. A claimed job ID cannot be reused.
- For each stable release review the official asset digest and update release.json in a PR. Check the Windows test, merge and redeploy both Workers. Keep the revisions table across deployments. Stop before revision 65536. Disable the production workflow and revoke Azure access to suspend signing.

## Storage and cleanup

See [What we keep](README.md#what-we-keep) for the user-facing timelines. Both Worker deployments share these stores.

| Store | Contents and cleanup |
|---|---|
| D1 `requests` | Request and job IDs, account ID, branding fingerprint, pending GitHub username, save preference, state, version, revision and timestamps. Rebuilds update the same row. Queued or building jobs time out after an hour. The timeout marks them failed and leaves the existing retention deadline in place. |
| R2 `brands/` | App name and normalized pixels keyed by request ID. Saved requests lose their expiry when queued. A blanket lifecycle rule here would delete saved branding. |
| R2 `packages/` | Signed MSIX keyed by job ID. The two-day lifecycle rule is a backstop for orphaned files. The Worker checks the 24-hour download deadline on every request. |
| D1 `approvals` | Account ID derived by HMAC from the numeric GitHub ID, branding fingerprint, HMAC proof and approval time. No automatic expiry. Revoke to remove the approval and matching requests. |
| D1 `cleanup` | R2 object key and next deletion time. Uploads start with a one-hour cleanup deadline. Publishing the artwork clears that entry. Retired files stay listed until R2 confirms deletion. |
| D1 `usage` | Hashed account ID, event type and time. Deleting a request leaves usage intact. Cleanup removes events after 31 days. |
| D1 `revisions` and `budget` | Last allocated revision per Gorilla version and global limits. Keep indefinitely to prevent version reuse. Contains no account or branding data. |

The user Worker runs cleanup every 10 minutes and tries up to 15 files per run. Failed deletions wait 10 minutes before another attempt. Expired or revoked items become inaccessible through the site even if cleanup is delayed. Check scheduled runs and monitor overdue entries in `cleanup` for a growing backlog.

The production workflow removes the local branding file and MSIX at job end. Cloudflare Access logs, database recovery history, GitHub Actions logs and Azure signing records have separate retention settings. Check those settings before promising a deletion deadline. If you record approval IDs outside the service, manage those records separately.
