# Gorilla Customizer

Give [Gorilla’s App Catalog](https://github.com/1dustindavis/gorilla) your own Start menu icon and name. The window title follows the name. Gorilla’s executables, service, execution alias and package family stay the same.

**This replaces your existing Gorilla installation.** You can’t install two brands side by side. A newer official release can restore the original branding. Returning to the same stock release is a downgrade.

## Request a build

Sign in with an invited email address, enter a name and pick a square PNG (256–2048 pixels, up to 2 MiB). Check the preview before submitting. You need permission to use the name and artwork.

An administrator reviews new branding. Once approved, the same account can reuse that exact name and icon. Select **Remember my branding** to build future releases without uploading the icon again. Otherwise you’ll need to resubmit it. Different browsers can resize the same image slightly differently and trigger another review.

Use **Refresh** to check progress. Download the signed package within 24 hours. Delete a request to remove its saved branding and download. The administrator can revoke the approval separately.

## What we keep

Your browser sends the app name and 300×300 icon pixels to Cloudflare. The original PNG, filename and metadata stay on your device. An admin can review your email, app name and icon. Only your signed-in account can download the package through the site.

| Data | How long we keep it |
|---|---|
| Invited email address in Cloudflare Access | Until an admin removes it from the access list. |
| Email on a pending request | Cleared on approval. Rejection or deletion removes the request. Previously approved submissions skip this step. |
| Name, icon and request awaiting review or a place in the queue | 7 days from submission, even if you checked **Remember my branding**. |
| Unsaved name and icon after queuing | Deleted from private storage once the package uploads successfully. If the build fails, they expire 24 hours after queuing. A retry restarts that clock. |
| Saved name, icon and request details after queuing | Until you delete the request or an admin revokes approval, even if the build fails. |
| Signed package containing the name and icon | Available for 24 hours from upload. Deletion, revocation or a rebuild can end access sooner. Unsaved request details expire with the download. |
| Approval fingerprint, account ID derived from your email, approval proof and date | Until an admin revokes approval. This lets us recognize the same branding without keeping the artwork. |
| Per-account build count and last attempt | Cleaned up after 24 hours without another counted build attempt. |

**Delete** removes that request and its files. To forget the approval too, ask an admin to revoke it. Removing access alone leaves saved data in place. We can’t recall packages you’ve already downloaded.

GitHub Actions receives a random job ID and retrieves the approved branding for the build. The runner sees the app name and pixels in plain text. We don’t send your email to the runner or publish the package as a GitHub artifact. Job IDs, times and status may be public. Avoid confidential branding.

Expiration ends access first. [Scheduled cleanup](HOSTING.md#storage-and-cleanup) removes expired records and files separately. Provider logs and backups follow their own retention settings.

## Build locally

Use Go 1.25 or later and a Windows SDK with MakeAppx on your PATH. Download the official x64 MSIX specified in [release.json](release.json).

```powershell
go build -o customizer.exe .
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
