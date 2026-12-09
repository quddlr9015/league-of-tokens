#!/usr/bin/env bash
# Builds, signs and notarizes the Mac app for Apple silicon and Intel, and puts its release files in dist/: the DMGs
# people download, the signed .app.tar.gz this app's updater installs, and the ZIPs the Electron versions (1.6.1 and
# before) update from. Needs the Developer ID certificate in the keychain, a notarytool keychain profile
# (APPLE_KEYCHAIN_PROFILE, from xcrun notarytool store-credentials) and the updater key (~/.tauri/league-of-tokens.key).
set -euo pipefail
cd "$(dirname "$0")/.."
: "${APPLE_KEYCHAIN_PROFILE:?Set APPLE_KEYCHAIN_PROFILE to a notarytool keychain profile.}"
version=$(node -p "require('./package.json').version")
export APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:-Developer ID Application}"
export TAURI_SIGNING_PRIVATE_KEY="${TAURI_SIGNING_PRIVATE_KEY:-$(cat ~/.tauri/league-of-tokens.key)}"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
mkdir -p dist

for arch in arm64 x64; do
  if [ "$arch" = arm64 ]; then target=aarch64-apple-darwin; else target=x86_64-apple-darwin; fi
  rustup target add "$target" >/dev/null
  npx tauri build --target "$target" --bundles app
  app="target/$target/release/bundle/macos/League of Tokens.app"
  name="League-of-Tokens-$version-mac-$arch"

  # Notarize the app and staple the ticket to it, so it opens without asking Apple first.
  ditto -c -k --keepParent "$app" "dist/$name.zip"
  xcrun notarytool submit "dist/$name.zip" --keychain-profile "$APPLE_KEYCHAIN_PROFILE" --wait
  xcrun stapler staple "$app"

  # The stapled app, zipped for the Electron versions and archived and signed for this app's updater. The archive
  # leaves out macOS's extended attributes: tar would add them as ._ files, which the updater cannot unpack.
  ditto -c -k --keepParent "$app" "dist/$name.zip"
  COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -czf "dist/$name.app.tar.gz" -C "$(dirname "$app")" "League of Tokens.app"
  npx tauri signer sign "dist/$name.app.tar.gz"

  # The DMG: the app beside a link to Applications, signed, notarized and stapled.
  stage=$(mktemp -d)
  ditto "$app" "$stage/League of Tokens.app"
  ln -s /Applications "$stage/Applications"
  hdiutil create -volname "League of Tokens" -srcfolder "$stage" -ov -format UDZO "dist/$name.dmg"
  rm -r "$stage"
  codesign --sign "$APPLE_SIGNING_IDENTITY" "dist/$name.dmg"
  xcrun notarytool submit "dist/$name.dmg" --keychain-profile "$APPLE_KEYCHAIN_PROFILE" --wait
  xcrun stapler staple "dist/$name.dmg"
done
