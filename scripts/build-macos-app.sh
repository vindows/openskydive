#!/usr/bin/env bash
# Builds, packages, and signs /Applications/OpenSkydive.app with a stable code-signing identity
# so macOS TCC permissions (Screen Recording, Accessibility, Input Monitoring) persist across rebuilds.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
MACOS_DIR="$REPO_ROOT/macos-app"
APP_BUNDLE="${OPENSKYDIVE_APP_BUNDLE:-/Applications/OpenSkydive.app}"
BUNDLE_ID="com.openskydive.app"
CERT_NAME="${OPENSKYDIVE_SIGN_CERT:-OpenSkydive Local Dev}"
BUILD_CONFIG="${OPENSKYDIVE_BUILD_CONFIG:-release}"
LAUNCH_AFTER_BUILD="${OPENSKYDIVE_LAUNCH:-1}"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "build-macos-app.sh must be run on macOS." >&2
  exit 1
fi

pick_signing_identity() {
  # 1. Explicit override
  if [[ -n "${OPENSKYDIVE_SIGN_IDENTITY:-}" ]]; then
    echo "$OPENSKYDIVE_SIGN_IDENTITY"
    return 0
  fi

  # 2. Reuse our dedicated local dev certificate if already installed
  if security find-identity -v -p codesigning 2>/dev/null | grep -Fq "\"$CERT_NAME\""; then
    echo "$CERT_NAME"
    return 0
  fi

  # 3. Reuse an existing Apple Development certificate if available in login Keychain
  local apple_dev_sha
  apple_dev_sha="$(
    security find-identity -v -p codesigning 2>/dev/null \
      | awk '/Apple Development:/ {print $2; exit}'
  )"
  if [[ -n "$apple_dev_sha" ]]; then
    echo "$apple_dev_sha"
    return 0
  fi

  # 4. Create a persistent self-signed Code Signing certificate in the user's login Keychain once
  echo "Creating persistent local Code Signing certificate '$CERT_NAME' so macOS permissions persist across rebuilds..." >&2
  local tmpdir
  tmpdir="$(mktemp -d)"
  trap 'rm -rf "$tmpdir"' RETURN

  cat > "$tmpdir/cert.cfg" <<EOF
[ req ]
distinguished_name = req_dn
x509_extensions = v3_codesign
prompt = no

[ req_dn ]
CN = $CERT_NAME
O = OpenSkydive Local

[ v3_codesign ]
basicConstraints = CA:FALSE
keyUsage = digitalSignature
extendedKeyUsage = codeSigning
EOF

  openssl req -x509 -newkey rsa:2048 -nodes \
    -keyout "$tmpdir/key.pem" \
    -out "$tmpdir/cert.pem" \
    -days 3650 \
    -config "$tmpdir/cert.cfg" >/dev/null 2>&1

  openssl pkcs12 -export \
    -out "$tmpdir/identity.p12" \
    -inkey "$tmpdir/key.pem" \
    -in "$tmpdir/cert.pem" \
    -passout pass:openskydive >/dev/null 2>&1

  local login_keychain
  login_keychain="$(security default-keychain -d user | tr -d ' "')"
  security import "$tmpdir/identity.p12" \
    -k "$login_keychain" \
    -P openskydive \
    -T /usr/bin/codesign \
    -T /usr/bin/security >/dev/null

  # Trust the self-signed cert for Code Signing in the user trust settings (no sudo required)
  security add-trusted-cert -p codeSign -k "$login_keychain" "$tmpdir/cert.pem" >/dev/null 2>&1 || true

  if security find-identity -v -p codesigning 2>/dev/null | grep -Fq "\"$CERT_NAME\""; then
    echo "$CERT_NAME"
    return 0
  fi

  # Fallback to ad-hoc only if Keychain import was blocked (e.g. headless CI)
  echo "-"
}

echo "==> Building OpenSkydive ($BUILD_CONFIG) in $MACOS_DIR"
cd "$MACOS_DIR"
swift build -c "$BUILD_CONFIG"
BIN_DIR="$(swift build -c "$BUILD_CONFIG" --show-bin-path)"
BIN_PATH="$BIN_DIR/OpenSkydive"

if [[ ! -x "$BIN_PATH" ]]; then
  echo "Expected compiled binary at $BIN_PATH" >&2
  exit 1
fi

# Stop any running instance cleanly before replacing the bundle
pkill -x OpenSkydive 2>/dev/null || true
sleep 0.4

echo "==> Packaging $APP_BUNDLE"
if [[ ! -w "$(dirname "$APP_BUNDLE")" ]]; then
  APP_BUNDLE="$HOME/Applications/OpenSkydive.app"
  mkdir -p "$HOME/Applications"
  echo "    (/Applications not writable; using $APP_BUNDLE)"
fi

mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
cp "$BIN_PATH" "$APP_BUNDLE/Contents/MacOS/OpenSkydive"
chmod +x "$APP_BUNDLE/Contents/MacOS/OpenSkydive"

cat > "$APP_BUNDLE/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>OpenSkydive</string>
  <key>CFBundleIdentifier</key>
  <string>$BUNDLE_ID</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>OpenSkydive</string>
  <key>CFBundleDisplayName</key>
  <string>OpenSkydive</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>OpenSkydive uses your microphone for voice commands and barge-in control.</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>OpenSkydive uses on-device speech recognition to transcribe your voice commands.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>OpenSkydive captures your active screen to understand context and assist with desktop actions.</string>
</dict>
</plist>
EOF

SIGN_IDENTITY="$(pick_signing_identity)"
echo "==> Signing $APP_BUNDLE with identity: $SIGN_IDENTITY"
if [[ "$SIGN_IDENTITY" == "-" ]]; then
  echo "    WARNING: Falling back to ad-hoc signing; macOS TCC permissions may reset on rebuild." >&2
  codesign --force --deep --sign - --identifier "$BUNDLE_ID" "$APP_BUNDLE"
else
  # Stable Designated Requirement tied to certificate + bundle identifier (NOT per-build CDHash)
  # so Screen Recording, Accessibility, and Input Monitoring survive every future rebuild.
  codesign --force --deep --sign "$SIGN_IDENTITY" --identifier "$BUNDLE_ID" "$APP_BUNDLE"
fi

echo "==> Verifying signature"
codesign --verify --verbose=2 "$APP_BUNDLE"
codesign -dv --requirements - "$APP_BUNDLE" 2>&1 | head -n 12 || true

if [[ "$LAUNCH_AFTER_BUILD" == "1" ]]; then
  echo "==> Launching $APP_BUNDLE"
  open "$APP_BUNDLE"
fi

echo "==> Done! OpenSkydive.app is installed at $APP_BUNDLE"
