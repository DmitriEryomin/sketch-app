# Sketch

A local desktop sketchbook with an infinite canvas, pressure-sensitive drawing tools, and editable project files.

## Download for Apple silicon

Open the [latest DMG](https://github.com/DmitriEryomin/sketch-app/releases/latest/download/Sketch-macos-arm64.dmg) and drag Sketch into **Applications**. Sketch checks for updates after launch. To check manually, choose **Sketch → Check for Updates…**. Installing an update restarts the app. Sketch asks you to save any unsaved drawing before it installs.

The [release history](https://github.com/DmitriEryomin/sketch-app/releases) includes the installer and SHA-256 checksums for every published version. Builds made before in-app updates were introduced need the first DMG installed manually.

## Run on macOS

Install Node.js, Rust through rustup, and Apple's Xcode command line tools. The repository pins the Rust toolchain.

```sh
npm ci
npm run tauri dev
```

Run `npm test` for the frontend tests and `cargo test --manifest-path src-tauri/Cargo.toml --locked` for the native test target after building the frontend. Build a local macOS application bundle with `npm run tauri -- build --bundles app`. The output is under `src-tauri/target/release/bundle/macos/`.

## Release setup

The **CI** workflow tests and builds PRs targeting `main`. On each push to `main`, **macOS release** tests the merged commit, then signs, notarizes, and publishes it. The delivery workflow starts at `v0.1.0` and uses its run number to assign the patch version. Rerunning the same workflow run preserves the version.

Before the first release merge, review the repository and its history for public visibility and make the source repository public. Enable release immutability in **Settings → General → Releases**. Protect `main` by requiring pull requests and the GitHub Actions **PR checks** job, with the branch up to date before merging. In **Settings → Environments**, create `macos-release` with a deployment branch rule allowing only `main`. GitHub Free supports these branch and environment protections on public repositories.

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

Use the [Apple signing and notarization setup](https://v2.tauri.app/distribute/sign/macos/) to obtain the Apple credentials. Set the secrets in GitHub or pipe values from local files through `gh secret set --env macos-release`. Keep a secure backup of the updater key and password. Existing installations verify updates with the embedded public key.

The initial encrypted updater key backup is in `~/Library/Application Support/Sketch Release Credentials/updater.key`. Its password is in the macOS Keychain item **Sketch Release Updater Password**. To upload those values from the Mac where the key was created, run these commands while authenticated to GitHub as the repository owner.

```sh
gh secret set TAURI_SIGNING_PRIVATE_KEY --env macos-release --repo DmitriEryomin/sketch-app \
  < "$HOME/Library/Application Support/Sketch Release Credentials/updater.key"
security find-generic-password -a "$(id -un)" -s "Sketch Release Updater Password" -w \
  | gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --env macos-release --repo DmitriEryomin/sketch-app
```

### Recover a failed release

Use **Re-run failed jobs** on the original Actions run after fixing the reported problem. Publication can replace assets on an incomplete draft. Published releases and their assets are immutable. If a release reaches users and needs to be rolled back, merge a PR that reverts the faulty change. The resulting higher version reaches installed copies through the updater. The earlier DMG remains in the release history for manual installation.

For rollout verification, open the first public DMG on an Apple silicon Mac, install it, and save a drawing. After the next release, confirm Sketch detects it, **Later** keeps the drawing open, canceling **Save As** leaves an unsaved drawing open, and completing **Install and Restart** starts the new version. Confirm the first DMG still downloads and rerunning its delivery keeps the newer release as **Latest**.

## Projects

**Save As** writes a versioned `.sk` file through a native save dialog. **Open** accepts both `.sk` and the earlier `.sketch.json` files. The app keeps one local recovery sketch. Use **Save As** to keep a portable copy.

Use Space-drag to pan and scroll to zoom. The Pencil has grades from 5H to 5B.

## Browser build

```sh
npm run build
python3 -m http.server 8765 --bind 127.0.0.1 --directory dist
```

The optional `node build-offline.mjs` command generates a standalone `Sketch.html` from the compiled browser build. The frontend uses TypeScript and browser APIs. Tauri handles the desktop shell and native file dialogs.
