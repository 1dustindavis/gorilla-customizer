# Gorilla Customizer

Give [Gorilla’s App Catalog](https://github.com/1dustindavis/gorilla) your own Start menu icon and name. The window title follows the name. Gorilla’s executables, service, execution alias and package family stay the same.

**This replaces your existing Gorilla installation.** You can’t install two brands side by side. A newer official release can restore the original branding. Returning to the same stock release is a downgrade.

## Request a build

Sign in with an invited email address, enter a name and pick a square PNG (256–2048 pixels, up to 2 MiB). Check the preview before submitting. You need permission to use the name and artwork.

An administrator reviews new branding. Once approved, the same account can reuse that exact name and icon. Select **Remember my branding** to build future releases without uploading the icon again. Otherwise you’ll need to resubmit it. Different browsers can resize the same image slightly differently and trigger another review.

Use **Refresh** to check progress. Download the signed package within 24 hours. Delete a request to remove its saved branding and download. The administrator can revoke the approval separately.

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
