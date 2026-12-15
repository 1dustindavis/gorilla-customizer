# Hosting

Deploy the same Worker twice. The user site handles submissions and downloads. The admin site has the approval key. Both use one private R2 bucket and D1 database. Neither site gets Azure credentials.

## Cloudflare

1. Create a private bucket and database. Use Wrangler 4.173 or later from the repo root.

   ```sh
   cp wrangler.jsonc wrangler.local.jsonc
   wrangler d1 create gorilla-customizer
   wrangler r2 bucket create gorilla-customizer
   ```

2. Replace both database ID placeholders in the local copy. Set both repository names if hosting a fork. Initialize D1 once.

   ```sh
   wrangler d1 execute gorilla-customizer --config wrangler.local.jsonc --remote --file web/schema.sql
   wrangler deploy --config wrangler.local.jsonc --env=""
   wrangler deploy --config wrangler.local.jsonc --env admin
   ```

3. Set Worker secrets in the dashboard. Generate distinct random values of at least 32 bytes for the keys and bearer token, encoded as hex. Copy the exact strings between the indicated locations.

   | Secret | User | Admin | GitHub production |
   |---|:---:|:---:|:---:|
   | OWNER_KEY | ✓ | ✓ | |
   | APPROVAL_KEY | | ✓ | ✓ |
   | ADMIN_EMAIL | | ✓ | |
   | RUNNER_TOKEN | ✓ | | ✓ |
   | DISPATCH_TOKEN | ✓ | ✓ | |

   Use a fine-grained GitHub token scoped to this repository with Actions write for dispatch. Protect it like a deployment credential. Rotating OWNER_KEY changes account identifiers. Rotating APPROVAL_KEY invalidates existing proofs, so revoke old approvals before rotating.

4. Configure Cloudflare Access for two custom hostnames before attaching them to the Workers. Allow specific invited emails on the user hostname and only the administrator on the admin hostname. Email one-time PIN works for both. Add a more specific Service Auth application for the user hostname’s `/runner/*` path allowing only a dedicated Access service token. Leave preview URLs, workers.dev and public bucket access disabled. Use direct Worker routes so the handler receives the Access identity.
5. Set an R2 lifecycle rule for `packages/` to delete abandoned uploads after two days. The app stops downloads after 24 hours and sweeps every ten minutes. Check your Cloudflare upload limit against the signed package size before each release.

## GitHub and Azure

Protect main, review changes to the workflows and signing code, and restrict the production environment to main. Keep a required reviewer during rollout. Configure a dedicated Azure identity with GitHub OIDC subject `repo:1dustindavis/gorilla-customizer:environment:production` and only the Certificate Profile Signer role on the intended profile. This implementation expects the official Gorilla publisher. Confirm your signing terms before making the service available.

In the production environment set the two shared secrets above and the following secrets.

- `RUNNER_ORIGIN` is the user site HTTPS origin without a trailing slash.
- `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are the Access service token credentials.
- `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` select the federated identity.
- `ARTIFACT_SIGNING_ENDPOINT`, `ARTIFACT_SIGNING_ACCOUNT` and `ARTIFACT_SIGNING_PROFILE` select the signer.

Before accepting submissions, try an invented brand. Check that the admin sees the expected pixels and email, a second account cannot download it, the installed package is correct and the Actions logs contain no branding. Repeat with an invalid input. Never enable production debug logging or publish the workspace as an artifact.

## Operations

- Review requests on the admin hostname. Record the short approval ID privately if you’ll need to revoke it later. Revocation removes matching saved requests and downloads. It cannot recall downloaded files. To remove a user, revoke their approvals, remove their Access entry and revoke active sessions.
- Pending submissions expire after seven days. Email is cleared on approval. The browser sends 300×300 RGBA pixels instead of the uploaded file. Unsaved branding is removed after successful upload or expires after a failed build. Saved branding stays until deletion or revocation. D1 retains pseudonymous approval fingerprints. Access and cloud provider logs can have separate retention policies.
- The runner checks the approval HMAC over the account identifier, name and pixels. It sees the branding in plaintext. Job IDs, timing and status can be public. Masking the name is a fallback. Never submit confidential artwork.
- Builds are limited to one per minute and ten per UTC day per account. An abandoned job fails after an hour. Retry from the site. A claimed job ID cannot be reused.
- For each stable release review the official asset digest and update release.json in a PR. Check the Windows test, merge and redeploy both Workers. Keep the revisions table across deployments. Stop before revision 65536. Disable the production workflow and revoke Azure access to suspend signing.
