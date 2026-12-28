# Gorilla Customizer

[**Open Gorilla Customizer**](https://gorilla-customizer.1dustindavis.workers.dev/)

Give [Gorilla’s App Catalog](https://github.com/1dustindavis/gorilla) your own Start menu icon and name. The window title follows the name. The service repackages an official Gorilla release and gives you a signed Windows MSIX.

**Installing the custom package replaces your existing Gorilla installation.** The package identity, executables, service and execution alias stay the same, so two brands can’t be installed side by side. A newer official release can restore the default branding. Going back to the same stock release or switching from a prerelease to an older stable version is a downgrade and may require uninstalling Gorilla first.

## Request a build

1. Sign in with a GitHub account that’s at least 30 days old. The latest stable release is selected by default. If a newer prerelease is available, you can choose it for testing.
2. Enter a name and choose a square PNG (256–2048 pixels per side, up to 2 MiB). Previews don’t count toward your limits. Use artwork and a name you have permission to use. Avoid confidential branding.
3. Select **Remember my branding for future releases** if you want to build again without uploading the icon. Click **Submit branding**.
4. Come back with the same GitHub account to check your request. When it’s ready, click **Download MSIX** next to the version you want. Each download is available for **15 days** from upload.

Names can be 3–50 characters. Start with an English letter or digit and end with a letter, digit or closing parenthesis. Spaces, periods, underscores, parentheses and hyphens are allowed inside the name.

### What happens after submission?

- **Waiting for approval** means an admin needs to review the name and icon. **Edit pending request** keeps your place and original expiration date without using another review slot.
- **Approved** means this account can reuse the exact name and icon for either release. The build normally starts automatically. If the release changed or the service hit a limit, choose an available release on the approved request and try again.
- **Build failed** lets you retry from the request. For unsaved branding, retry within 24 hours of queuing.
- **Ready to download** shows the full package version and expiration. The first three numbers identify the Gorilla release. The fourth is the custom build revision.

The page refreshes automatically during review and builds. You can also select **Refresh**.

### Building another version

Use the **Build** button on a saved request, or resubmit the same name and icon if you didn’t save them. Browsers can resize artwork differently. Use **Save preview PNG** before submitting to keep a copy of the exact 300×300 image.

You can keep stable and prerelease downloads at the same time. Building another release leaves an active download and its expiration alone. Requesting the same branding and release while it’s building or available reuses that request and its original save preference.

### Account limits

- One pending review at a time and up to 10 new reviews in any seven days. Deleting a request doesn’t reset this limit.
- Up to 10 builds per UTC day and 100 per UTC calendar month, at least a minute apart.
- Up to 30 requests at a time, including downloads. All accounts share a [service-wide build budget](HOSTING.md#abuse-controls).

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

The admin can receive [Pushover alerts](HOSTING.md#optional-pushover-alerts) when reviews are pending. Pushover gets the notification time, a generic message and the admin dashboard link. We leave out your username, branding and request ID.

GitHub Actions receives a random job ID and retrieves the approved branding for the build. The runner sees the app name and pixels in plain text. We don’t send your GitHub username to the runner or publish the package as a GitHub artifact. Job IDs, times and status are public on GitHub. Avoid confidential branding.

Deletion, revocation and expiration end access first. Interrupted artwork uploads are queued for cleanup after an hour. We keep the file key and retry time until storage confirms deletion. [Scheduled cleanup](HOSTING.md#storage-and-cleanup) removes expired records and files separately. Cloudflare uses your IP for short-term rate limiting and Turnstile checks new branding submissions. The app does not store it in D1 or R2. Provider logs and backups follow their own retention settings.

## What changes in the package?

The [customizer](package.go) replaces five logo images and updates the two display names, description and revision in the manifest. The [build workflow](.github/workflows/build.yml) checks the official download’s SHA-256 and publisher signature, compares the payload before and after signing, and returns the signed package to private storage. Packaging and signing regenerate the block map and signature and can change the content types and code integrity catalog.

## Build locally

On Windows, use PowerShell from the repo root with Node.js 24, Go 1.25 or later and the Windows SDK. Put the SDK’s x64 `MakeAppx.exe` on your PATH. Supply your own `icon.png` and choose a unique revision from 1 to 65535 for each distinct package of the same release.

```powershell
./scripts/base.ps1
./customizer.exe customize --base input.msix --name "Example Center" --icon icon.png --revision 1 --output example.msix
./customizer.exe verify --base input.msix --name "Example Center" --icon icon.png --revision 1 --output example.msix
```

The first command downloads and verifies the latest stable package, writes `input.msix` and `release.json`, and builds `customizer.exe`. Use `./scripts/base.ps1 prerelease` for the newer prerelease. **Local output is unsigned.**

To check a hosted build, use the same base release and run only the `verify` command after setup. Substitute the downloaded MSIX, its fourth version number, the submitted name and the preview PNG. The browser and Go can resize the original differently. Keep the matching `input.msix` and `release.json` if you’ll verify later. Running the setup script again replaces them.

The verifier checks the base digest and compares the expected payload. It skips the block map, content types, signature and code integrity catalog. Check a hosted download’s [signature](scripts/signature.ps1) separately on Windows. For example, run `./scripts/signature.ps1 ./gorilla-2.31.19.2.msix`.

## Development

```sh
go test ./...
node --test web/worker.test.mjs scripts/deploy.test.mjs
```

For the package comparison test, run `./scripts/base.ps1` and set `$env:TEST_MSIX = "input.msix"` in PowerShell before running the Go tests. The installation and upgrade test runs on a clean GitHub-hosted Windows runner.

See [Hosting](HOSTING.md) for deployment and signing, [open an issue](https://github.com/1dustindavis/gorilla-customizer/issues/new) for ordinary bugs or [report a security or privacy issue privately](SECURITY.md). Keep personal details and branding out of public issues.

Licensed under [Apache 2.0](LICENSE), like Gorilla.
