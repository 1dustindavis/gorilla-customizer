# Gorilla Customizer

Give [Gorilla’s App Catalog](https://github.com/1dustindavis/gorilla) your own Start menu icon and name. The window title follows the name. Gorilla’s executables, service, execution alias and package family stay the same.

**This replaces your existing Gorilla installation.** You can’t install two brands side by side. A newer official release can restore the original branding. Returning to the same stock release is a downgrade.

## Request a build

The latest stable Gorilla release is selected by default. If there’s a newer prerelease, you can choose it for testing. Returning to stable may require uninstalling the newer version first.

Sign in with a GitHub account at least 30 days old, enter a name and pick a square PNG (256–2048 pixels, up to 2 MiB). Try as many icons as you like in the preview. Changing the preview or saving its PNG uses no review or build quota. You need permission to use the name and artwork.

Cloudflare Turnstile checks new submissions. An administrator reviews new branding. Once approved, the same account can reuse that exact name and icon. Select **Remember my branding** to build future releases without uploading the icon again. Otherwise you’ll need to resubmit it. Different browsers can resize the same image slightly differently and trigger another review.

Use **Edit pending request** to change the name or icon before review. Replacing it keeps your place in the queue and the original expiration date without using another review slot. Once approved, a different name or icon needs a new review.

You can have one pending request and start 10 reviews in any seven days. Deleting a request doesn’t reset the limit. You can start 10 builds per UTC day and 100 per UTC calendar month, at least a minute apart. You can keep up to 30 requests at a time, including downloads. Your account shares a service-wide budget with other users. If capacity runs out, you can retry approved branding later.

**Waiting for approval** means an admin still needs to review your branding. **Approved** means you can reuse it for either release. If your chosen version is superseded before the build starts, choose a current version on the approved request. Building a different version keeps your existing download. Each additional build appears as a separate request with its own expiration date. Only one copy of your branding needs to be saved.

Submitting the same branding for the same release again while it’s building or available for download reuses that request and its original save preference.

Use **Refresh** to check progress. Download the signed package within 15 days. Delete a request to remove its saved branding and download. The administrator can revoke the approval separately.

## What we keep

Your browser sends the app name and 300×300 icon pixels to Cloudflare. The original PNG, filename and metadata stay on your device. An admin can review your GitHub username, app name and icon. Only your signed-in account can download the package through the site.

| Data | How long we keep it |
|---|---|
| GitHub profile and OAuth token | Used during sign-in. We request no email or repository permissions. We discard the token, raw account ID and account creation date after sign-in. |
| Browser cookies | The sign-in cookie lasts up to 10 minutes. The signed session cookie contains your username and hashed account ID for up to 8 hours. Sign out to clear it sooner. |
| GitHub username on a pending request | Cleared on approval. Rejection or deletion removes the request. Previously approved submissions skip this step. |
| Name, icon and request awaiting review or a place in the queue | 7 days from submission, even if you checked **Remember my branding**. |
| Unsaved name and icon after queuing | Queued for deletion once the package uploads successfully. If the build fails, they expire 24 hours after queuing. A retry restarts that clock. |
| Saved name, icon and request details after queuing | Until you delete the request or an admin revokes approval, even if the build fails. |
| Signed package containing the name and icon | Available for 15 days from upload. Deletion or revocation can end access sooner. Unsaved request details expire with the download. |
| Approval fingerprint, account ID derived from your numeric GitHub ID, approval proof and date | Until an admin revokes approval. This lets us recognize the same branding without keeping the artwork. |
| Review and build timestamps with a hashed account ID | Cleaned up after 31 days, including deleted requests and failed build attempts. |

**Delete** removes that request and its files. Other requests and downloads are unaffected. To forget the approval too, ask an admin to revoke it. Signing out leaves saved data in place. We can’t recall packages you’ve already downloaded.

GitHub Actions receives a random job ID and retrieves the approved branding for the build. The runner sees the app name and pixels in plain text. We don’t send your GitHub username to the runner or publish the package as a GitHub artifact. Job IDs, times and status may be public. Avoid confidential branding.

Deletion, revocation and expiration end access first. Interrupted artwork uploads are queued for cleanup after an hour. We keep the file key and retry time until storage confirms deletion. [Scheduled cleanup](HOSTING.md#storage-and-cleanup) removes expired records and files separately. Cloudflare uses your IP for short-term rate limiting. The app does not store it in D1 or R2. Provider logs and backups follow their own retention settings.

## Build locally

Use Node 24, Go 1.25 or later and a Windows SDK with MakeAppx on your PATH. The first command downloads and verifies the latest stable MSIX and writes its version and digest to a local `release.json`. Use `./scripts/base.ps1 prerelease` for the newer prerelease.

```powershell
./scripts/base.ps1
./customizer.exe customize --base input.msix --name "Example Center" --icon icon.png --revision 1 --output example.msix
./customizer.exe verify --base input.msix --name "Example Center" --icon icon.png --revision 1 --output example.msix
```

Local output is unsigned. Use a unique fourth version component for each distinct package. Production allocates revisions automatically. The local verifier checks the pinned input digest and compares the package payload with the expected changes. It skips the block map, content types, signature and code integrity catalog. Check signatures separately with Windows. For a hosted build, click **Save preview PNG** before submitting and use that image to verify the result. The browser and Go can resize the original differently.

## Development

```sh
go test ./...
node --test web/worker.test.mjs
```

Use Node 24. Set `TEST_MSIX` to the official package path to include the release comparison. Windows CI also runs the installed app with a disposable certificate. Only run the installation test in a throwaway VM.

Licensed under [Apache 2.0](LICENSE), like Gorilla.

See [Hosting](HOSTING.md) for access policies, secrets and release updates.
