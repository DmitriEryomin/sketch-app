#!/usr/bin/env bash
set -euo pipefail

for name in APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_API_KEY APPLE_API_ISSUER \
  APPLE_API_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD; do
  if [[ -z "${!name:-}" ]]; then
    printf 'Missing %s in the macos-release environment.\n' "$name" >&2
    exit 1
  fi
done

if [[ ! "${GITHUB_RUN_NUMBER:-}" =~ ^[1-9][0-9]*$ ]]; then
  echo 'Missing a valid delivery workflow run number.' >&2
  exit 1
fi

version="0.1.$((GITHUB_RUN_NUMBER - 1))"
target=aarch64-apple-darwin
bundle="src-tauri/target/$target/release/bundle"
app="$bundle/macos/Sketch.app"
dmg="$bundle/dmg/Sketch_${version}_aarch64.dmg"
assets="$RUNNER_TEMP/sketch-release"
work=$(mktemp -d "$RUNNER_TEMP/sketch-signing.XXXXXXXX")
trap 'rm -rf "$work"' EXIT

umask 077
export APPLE_API_KEY_PATH="$work/AuthKey.p8"
printf '%s\n' "$APPLE_API_PRIVATE_KEY" > "$APPLE_API_KEY_PATH"
unset APPLE_API_PRIVATE_KEY

jq -n --arg version "$version" --arg build "$GITHUB_RUN_NUMBER" '{
  version: $version,
  bundle: {createUpdaterArtifacts: true, macOS: {bundleVersion: $build}}
}' > "$work/tauri-release.json"

npm run tauri -- build --ci --target "$target" --bundles app,dmg \
  --config "$work/tauri-release.json" -- --locked

test "$(lipo -archs "$app/Contents/MacOS/sketch-app")" = arm64
test "$(plutil -extract CFBundleShortVersionString raw -o - "$app/Contents/Info.plist")" = "$version"
codesign --verify --deep --strict "$app"
xcrun stapler validate "$app"
codesign --verify --strict "$dmg"

# Tauri notarizes the app bundle. Submit the finished disk image separately.
xcrun notarytool submit "$dmg" --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" \
  --issuer "$APPLE_API_ISSUER" --wait --timeout 45m --output-format json > "$work/notary.json"
jq -e '.status == "Accepted"' "$work/notary.json" > /dev/null
xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"

mkdir "$assets"
cp "$dmg" "$assets/Sketch-macos-arm64.dmg"
cp "$app.tar.gz" "$assets/Sketch.app.tar.gz"
cp "$app.tar.gz.sig" "$assets/Sketch.app.tar.gz.sig"

(
  cd "$assets"
  jq -n --arg version "$version" \
    --arg url "https://github.com/$GITHUB_REPOSITORY/releases/download/v$version/Sketch.app.tar.gz" \
    --rawfile signature Sketch.app.tar.gz.sig \
    '{version: $version, platforms: {"darwin-aarch64": {url: $url, signature: ($signature | rtrimstr("\n"))}}}' \
    > latest.json
  shasum -a 256 Sketch-macos-arm64.dmg Sketch.app.tar.gz Sketch.app.tar.gz.sig latest.json > SHA256SUMS
)

printf 'version=%s\n' "$version" >> "$GITHUB_OUTPUT"
