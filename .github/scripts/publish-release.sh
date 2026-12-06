#!/usr/bin/env bash
set -euo pipefail

repo="$GITHUB_REPOSITORY"
version="$SKETCH_RELEASE_VERSION"
tag="v$version"
assets="$RUNNER_TEMP/sketch-release"
macos_files=(Sketch-macos-arm64.dmg Sketch.app.tar.gz Sketch.app.tar.gz.sig)
windows_files=(Sketch-windows-x64-setup.exe Sketch-windows-x64-setup.exe.sig)
files=("${macos_files[@]}" "${windows_files[@]}" latest.json SHA256SUMS)

if [[ ! "$version" =~ ^0\.1\.(0|[1-9][0-9]*)$ ]]; then
  echo "Invalid release version: $version" >&2
  exit 1
fi

if [[ "$(gh api "repos/$repo" --jq '.private')" != false ]]; then
  echo 'The repository must be public before publishing the installer and updater feed.' >&2
  exit 1
fi

work=$(mktemp -d "$RUNNER_TEMP/sketch-publish.XXXXXXXX")
trap 'rm -rf "$work"' EXIT

jq -er '.plugins.updater.pubkey' src-tauri/tauri.conf.json | base64 --decode > "$work/updater.pub"
cd "$assets"
for platform in macos windows; do
  (cd "$platform" && sha256sum --check --strict SHA256SUMS)
done
cp -- "${macos_files[@]/#/macos/}" "${windows_files[@]/#/windows/}" .

for update in Sketch.app.tar.gz Sketch-windows-x64-setup.exe; do
  tr -d '\r\n' < "$update.sig" | base64 --decode > "$work/update.minisig"
  minisign -Vm "$update" -p "$work/updater.pub" -x "$work/update.minisig"
done

jq -n --arg version "$version" \
  --arg base "https://github.com/$repo/releases/download/$tag" \
  --rawfile macos_signature Sketch.app.tar.gz.sig \
  --rawfile windows_signature Sketch-windows-x64-setup.exe.sig \
  '{
    version: $version,
    platforms: {
      "darwin-aarch64": {
        url: ($base + "/Sketch.app.tar.gz"),
        signature: ($macos_signature | gsub("[\r\n]"; ""))
      },
      "windows-x86_64": {
        url: ($base + "/Sketch-windows-x64-setup.exe"),
        signature: ($windows_signature | gsub("[\r\n]"; ""))
      }
    }
  }' > latest.json
sha256sum "${macos_files[@]}" "${windows_files[@]}" latest.json > SHA256SUMS

tag_sha=$(gh api "repos/$repo/git/matching-refs/tags/$tag" \
  --jq ".[] | select(.ref == \"refs/tags/$tag\") | .object.sha")
if [[ -n "$tag_sha" && "$tag_sha" != "$GITHUB_SHA" ]]; then
  echo "$tag already points to a different commit." >&2
  exit 1
fi

# Listing releases also finds drafts whose tag has not been created yet.
release=$(gh api --paginate "repos/$repo/releases?per_page=100" --jq ".[] | select(.tag_name == \"$tag\")")
if [[ -z "$release" ]]; then
  release=$(gh api --method POST "repos/$repo/releases" \
    -f tag_name="$tag" -f name="Sketch $version" -f target_commitish="$GITHUB_SHA" \
    -F draft=true -F generate_release_notes=true)
fi
if [[ "$(jq -r '.draft' <<< "$release")" == false ]]; then
  test "$tag_sha" = "$GITHUB_SHA"
  echo "$tag is already published."
  exit 0
fi
if [[ "$(jq -r '.target_commitish' <<< "$release")" != "$GITHUB_SHA" ]]; then
  echo "The existing draft for $tag targets a different commit." >&2
  exit 1
fi

release_id=$(jq -er '.id' <<< "$release")
gh release upload "$tag" "${files[@]}" --repo "$repo" --clobber

uploaded=$(gh api "repos/$repo/releases/$release_id/assets")
for file in "${files[@]}"; do
  digest=$(sha256sum "$file")
  jq -e --arg name "$file" --arg digest "sha256:${digest%% *}" \
    'any(.[]; .name == $name and .state == "uploaded" and .digest == $digest)' \
    <<< "$uploaded" > /dev/null
done

latest=''
if ! latest=$(gh api "repos/$repo/releases/latest" --jq '.tag_name' 2> "$work/latest-error"); then
  if ! grep -Fq '(HTTP 404)' "$work/latest-error"; then
    cat "$work/latest-error" >&2
    exit 1
  fi
  latest=''
fi

make_latest=true
if [[ -n "$latest" && "$(printf '%s\n' "$latest" "$tag" | sort -V | tail -n 1)" != "$tag" ]]; then
  make_latest=false
fi

gh api --method PATCH "repos/$repo/releases/$release_id" \
  -F draft=false -f make_latest="$make_latest" --jq '.html_url'
