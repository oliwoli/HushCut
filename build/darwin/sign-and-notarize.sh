#!/usr/bin/env bash
set -euo pipefail

APP_ONLY=false
DMG_ONLY=false
case "${1:-}" in
  --app-only)
    APP_ONLY=true
    ;;
  --dmg-only)
    DMG_ONLY=true
    ;;
  "")
    ;;
  *)
    echo "usage: $0 [--app-only | --dmg-only]" >&2
    exit 2
    ;;
esac

APP_BUNDLE="${APP_BUNDLE:-bin/HushCut.app}"
DMG_PATH="${DMG_PATH:-bin/HushCut-macOS.dmg}"
ENTITLEMENTS="${ENTITLEMENTS:-code-signing/entitlements.plist}"
IDENTITY="${SIGN_IDENTITY:-}"

if [[ ! -d "$APP_BUNDLE" ]]; then
  echo "error: $APP_BUNDLE not found (run 'wails3 task darwin:package' first)" >&2
  exit 1
fi

if [[ -z "$IDENTITY" ]]; then
  IDENTITY="$(security find-identity -v -p codesigning | awk -F'"' '/Developer ID Application:/ { print $2; exit }')"
fi

if [[ -z "$IDENTITY" ]]; then
  echo "error: no Developer ID Application signing identity found (set SIGN_IDENTITY or import cert into Keychain)" >&2
  exit 1
fi

if [[ "$DMG_ONLY" != "true" ]]; then
  echo "==> Signing with identity: $IDENTITY"
  xattr -cr "$APP_BUNDLE"

  # Sign nested Mach-O binaries (PyInstaller python_backend, Python libs/dylibs/so) inside-out
  while IFS= read -r -d '' bin; do
    if file -b "$bin" | grep -q "Mach-O"; then
      codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$IDENTITY" "$bin"
    fi
  done < <(find "$APP_BUNDLE/Contents/Resources" -type f -print0)

  # Sign main executable and .app bundle
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$IDENTITY" "$APP_BUNDLE/Contents/MacOS/HushCut"
  codesign --force --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$IDENTITY" "$APP_BUNDLE"
  codesign --verify --deep --strict --verbose=2 "$APP_BUNDLE"

  if [[ "$APP_ONLY" == "true" ]]; then
    exit 0
  fi
fi

echo "==> Creating DMG: $DMG_PATH"
BIN_DIR="$(dirname "$DMG_PATH")"
DMG_BASENAME="$(basename "$DMG_PATH")"
if command -v create-dmg >/dev/null 2>&1; then
  (
    cd "$BIN_DIR"
    rm -f HushCut*.dmg
    create-dmg "$(basename "$APP_BUNDLE")" --overwrite --no-code-sign
    built_dmg="$(find . -maxdepth 1 -name 'HushCut*.dmg' -print -quit)"
    if [[ -z "$built_dmg" ]]; then
      echo "error: create-dmg did not produce a DMG in $BIN_DIR" >&2
      exit 1
    fi
    if [[ "$(basename "$built_dmg")" != "$DMG_BASENAME" ]]; then
      mv -f "$built_dmg" "$DMG_BASENAME"
    fi
  )
else
  wails3 task darwin:create:dmg
  if [[ -f "bin/HushCut.dmg" && "$DMG_PATH" != "bin/HushCut.dmg" ]]; then
    mv -f "bin/HushCut.dmg" "$DMG_PATH"
  fi
fi

codesign --force --timestamp --sign "$IDENTITY" "$DMG_PATH"

if [[ -n "${NOTARY_PROFILE:-}" ]]; then
  echo "==> Notarizing $DMG_PATH using keychain profile '$NOTARY_PROFILE'..."
  xcrun notarytool submit "$DMG_PATH" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$DMG_PATH"
  xcrun stapler validate "$DMG_PATH"
elif [[ -n "${APPLE_ID:-}" && -n "${APPLE_TEAM_ID:-}" && -n "${APPLE_APP_SPECIFIC_PASSWORD:-}" ]]; then
  echo "==> Notarizing $DMG_PATH using Apple ID credentials..."
  xcrun notarytool submit "$DMG_PATH" \
    --apple-id "$APPLE_ID" \
    --team-id "$APPLE_TEAM_ID" \
    --password "$APPLE_APP_SPECIFIC_PASSWORD" \
    --wait
  xcrun stapler staple "$DMG_PATH"
  xcrun stapler validate "$DMG_PATH"
else
  echo "==> Skipping notarization (set NOTARY_PROFILE or APPLE_ID/APPLE_TEAM_ID/APPLE_APP_SPECIFIC_PASSWORD to notarize & staple)"
fi

echo "==> Done: $DMG_PATH"
