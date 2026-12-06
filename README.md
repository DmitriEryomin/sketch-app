# Sketch

A local desktop sketchbook with an infinite canvas, pressure-sensitive drawing tools, and editable project files.

## Download Sketch

- **Apple silicon.** Open the [latest DMG](https://github.com/DmitriEryomin/sketch-app/releases/latest/download/Sketch-macos-arm64.dmg) and drag Sketch into **Applications**. To check for updates manually, choose **Sketch → Check for Updates…**.
- **Windows x64.** Run the [latest Windows installer](https://github.com/DmitriEryomin/sketch-app/releases/latest/download/Sketch-windows-x64-setup.exe). To check for updates manually, choose **Help → Check for Updates…**.

Sketch checks for updates after launch and asks you to save any unsaved drawing before installing and restarting. The [release history](https://github.com/DmitriEryomin/sketch-app/releases) includes the installers and SHA-256 checksums for each published version. Builds made before in-app updates were introduced need the first installer run manually.

## Run on macOS

Install Node.js, Rust through rustup, and Apple's Xcode command line tools. The repository pins the Rust toolchain.

```sh
npm ci
npm run tauri dev
```

Run `npm test` for the frontend tests and `cargo test --manifest-path src-tauri/Cargo.toml --locked` for the native test target after building the frontend. Build a local macOS application bundle with `npm run tauri -- build --bundles app`. The output is under `src-tauri/target/release/bundle/macos/`.

## Build on Windows

Install Node.js, Rust through rustup, and [Tauri's Windows prerequisites](https://v2.tauri.app/start/prerequisites/). To build a local x64 installer, run these commands on Windows.

```powershell
npm ci
npm test
npm run tauri -- build --target x86_64-pc-windows-msvc --bundles nsis --no-sign -- --locked
```

The installer is under `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`.

## Release setup

The **CI** workflow tests and builds PRs targeting `main` on macOS and Windows. On each push to `main`, **Desktop release** builds both signed installers from the merged commit and publishes them together after validation. The workflow starts at `v0.1.0` and uses its run number to assign the patch version. Rerunning the same workflow run preserves the version.

Before the first release merge, review the repository and its history for public visibility and make the source repository public. Enable release immutability in **Settings → General → Releases**. Protect `main` by requiring pull requests and both GitHub Actions checks, **PR checks (macOS arm64)** and **PR checks (Windows x64)**, with the branch up to date before merging. Set the deployment branch rules for the `macos-release` and `windows-release` environments to allow only `main`. GitHub Free supports these branch and environment protections on public repositories.

### macOS signing

Add these secrets to the `macos-release` environment.

| Secret | Value |
| --- | --- |
| `APPLE_CERTIFICATE` | Base64-encoded Developer ID Application certificate and private key exported as a `.p12` |
| `APPLE_CERTIFICATE_PASSWORD` | Password for the `.p12` export |
| `APPLE_API_KEY` | App Store Connect team API key ID |
| `APPLE_API_ISSUER` | App Store Connect team API issuer ID |
| `APPLE_API_PRIVATE_KEY` | Contents of the App Store Connect `.p8` team key used for notarization |
| `TAURI_SIGNING_PRIVATE_KEY` | Existing Tauri updater private key matching the public key in `src-tauri/tauri.conf.json` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Password for the Tauri updater private key |

Use the [Apple signing and notarization setup](https://v2.tauri.app/distribute/sign/macos/) to obtain the Apple credentials.

### Windows signing

Create an [Azure Artifact Signing account and Public Trust certificate profile](https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart) for an eligible publisher. Set up a [Microsoft Entra federated identity for GitHub Actions](https://learn.microsoft.com/en-us/azure/developer/github/connect-from-azure-openid-connect) with subject `repo:DmitriEryomin/sketch-app:environment:windows-release` and audience `api://AzureADTokenExchange`. Give the identity the **Artifact Signing Certificate Profile Signer** role on the certificate profile.

In the `windows-release` GitHub environment, set these variables. Azure login uses GitHub OIDC.

| Variable | Value |
| --- | --- |
| `AZURE_CLIENT_ID` | Application (client) ID of the federated identity |
| `AZURE_TENANT_ID` | Microsoft Entra directory (tenant) ID |
| `AZURE_SIGNING_ENDPOINT` | Regional Artifact Signing endpoint |
| `AZURE_SIGNING_ACCOUNT` | Artifact Signing account name |
| `AZURE_SIGNING_PROFILE` | Public Trust certificate profile name |

### Updater signing

Set `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` to the same values in both release environments. Keep a secure backup of the updater key and password. Existing installations verify updates with the embedded public key.

The initial encrypted updater key backup is in `~/Library/Application Support/Sketch Release Credentials/updater.key`. Its password is in the macOS Keychain item **Sketch Release Updater Password**. To upload those values from the Mac where the key was created, run these commands while authenticated to GitHub as the repository owner.

```sh
for environment in macos-release windows-release; do
  gh secret set TAURI_SIGNING_PRIVATE_KEY --env "$environment" --repo DmitriEryomin/sketch-app \
    < "$HOME/Library/Application Support/Sketch Release Credentials/updater.key"
  security find-generic-password -a "$(id -un)" -s "Sketch Release Updater Password" -w \
    | gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --env "$environment" --repo DmitriEryomin/sketch-app
done
```

### Recover a failed release

Use **Re-run failed jobs** on the original Actions run after fixing the reported problem. Publication can replace assets on an incomplete draft. Published releases and their assets are immutable. If a release reaches users and needs to be rolled back, merge a PR that reverts the faulty change. The resulting higher version reaches installed copies through the updater. Earlier installers remain in the release history for manual installation.

For rollout verification, install the first public release on an Apple silicon Mac and a Windows x64 PC. On both platforms, confirm the next release is detected, **Later** keeps the drawing open, canceling **Save As** leaves an unsaved drawing open, and completing **Install and Restart** starts the new version. Verify that both installers for the first version still download and that rerunning its delivery keeps the newer release as **Latest**.

## Projects

**Save As** writes a versioned `.sk` file through a native save dialog. **Open** accepts both `.sk` and the earlier `.sketch.json` files. The app keeps one local recovery sketch. Use **Save As** to keep a portable copy.

Use Space-drag to pan and scroll to zoom. The Pencil has grades from 5H to 5B.

## Browser build

```sh
npm run build
python3 -m http.server 8765 --bind 127.0.0.1 --directory dist
```

The optional `node build-offline.mjs` command generates a standalone `Sketch.html` from the compiled browser build. The frontend uses TypeScript and browser APIs. Tauri handles the desktop shell and native file dialogs.
