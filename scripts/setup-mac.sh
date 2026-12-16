#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
MACOS_APP_DIR="${ROOT_DIR}/macos-app"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

info()  { echo -e "${BLUE}[OpenSkydive]${NC} $*"; }
ok()    { echo -e "${GREEN}[OK]${NC} $*"; }
warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
fail()  { echo -e "${RED}[ERROR]${NC} $*" >&2; exit 1; }

INSTALL_XCODEGEN=0
for arg in "$@"; do
  case "$arg" in
    --install-xcodegen) INSTALL_XCODEGEN=1 ;;
    -h|--help)
      echo "Usage: $(basename "$0") [--install-xcodegen]"
      echo "Checks macOS 14.2+, Node 22+, pnpm, builds @openskydive packages, and generates OpenSkydive.xcodeproj."
      exit 0
      ;;
    *)
      fail "Unknown option: $arg"
      ;;
  esac
done

# 1. Verify macOS 14.2+
if [[ "$(uname -s)" != "Darwin" ]]; then
  fail "This setup script must be run on macOS (detected: $(uname -s))."
fi

MACOS_VERSION="$(sw_vers -productVersion)"
MACOS_MAJOR="$(echo "$MACOS_VERSION" | cut -d. -f1)"
MACOS_MINOR="$(echo "$MACOS_VERSION" | cut -d. -f2)"
if (( MACOS_MAJOR < 14 )) || (( MACOS_MAJOR == 14 && MACOS_MINOR < 2 )); then
  fail "macOS 14.2+ is required for ScreenCaptureKit SCScreenshotManager (detected: ${MACOS_VERSION})."
fi
ok "macOS ${MACOS_VERSION} detected."

# 2. Verify Node 22+
if ! command -v node >/dev/null 2>&1; then
  fail "Node.js 22+ is required. Install via Homebrew (brew install node@22) or nvm."
fi
NODE_VERSION="$(node -v | sed 's/^v//')"
NODE_MAJOR="$(echo "$NODE_VERSION" | cut -d. -f1)"
if (( NODE_MAJOR < 22 )); then
  fail "Node.js 22+ is required (detected: v${NODE_VERSION})."
fi
ok "Node.js v${NODE_VERSION} detected."

# 3. Verify pnpm
if ! command -v pnpm >/dev/null 2>&1; then
  fail "pnpm is required. Enable it with 'corepack enable && corepack prepare pnpm@latest --activate' or 'brew install pnpm'."
fi
ok "pnpm $(pnpm -v) detected."

# 4. Install dependencies and build workspace (protocol + daemon)
info "Installing workspace dependencies and building OpenSkydive packages..."
cd "$ROOT_DIR"
pnpm install
pnpm -r build
ok "Workspace packages (@openskydive/protocol, @openskydive/daemon) built."

# 5. Check / optionally install XcodeGen and generate OpenSkydive.xcodeproj
if ! command -v xcodegen >/dev/null 2>&1; then
  warn "XcodeGen is not installed."
  if [[ "$INSTALL_XCODEGEN" -eq 1 ]]; then
    command -v brew >/dev/null 2>&1 || fail "Homebrew is required to install XcodeGen automatically."
    info "Installing XcodeGen via Homebrew..."
    brew install xcodegen
  elif [[ -t 0 ]] && command -v brew >/dev/null 2>&1; then
    read -r -p "Install XcodeGen via Homebrew now (brew install xcodegen)? [y/N] " reply
    if [[ "$reply" =~ ^[Yy]$ ]]; then
      brew install xcodegen
    else
      warn "Skipping XcodeGen install. Run 'brew install xcodegen && (cd macos-app && xcodegen generate)' later."
    fi
  else
    warn "Run 'brew install xcodegen' (or re-run with --install-xcodegen) to generate OpenSkydive.xcodeproj."
  fi
fi

if command -v xcodegen >/dev/null 2>&1; then
  info "Generating macos-app/OpenSkydive.xcodeproj via XcodeGen..."
  (cd "$MACOS_APP_DIR" && xcodegen generate)
  ok "Generated ${MACOS_APP_DIR}/OpenSkydive.xcodeproj."
fi

cat <<EOF

================================================================================
 OpenSkydive macOS Setup Complete
================================================================================

1. Start the local OpenSkydive daemon (Terminal 1):
     cd "${ROOT_DIR}"
     pnpm daemon:start

2. Open and run the native macOS app in Xcode:
     open "${MACOS_APP_DIR}/OpenSkydive.xcodeproj"
   Then select your Apple Development Signing Team in Signing & Capabilities,
   and press Cmd+R to build & run OpenSkydive.

3. (Optional — Milestone 3 Local Apple Silicon MLX Sidecar) Run local System 1/2 models on-device:
     cd "${ROOT_DIR}"
     pip install -r local-mlx-sidecar/requirements-mac.txt
     python3 local-mlx-sidecar/server.py --port 4791
   Then enable "Enable Local MLX Mode" in the Menu Bar popover (or Web Console -> Local & Macros).
   Recommended Apple Silicon profiles:
     - 16GB Unified Memory: Mage-VL-Cowork-4B (plus Qwen3-VL-2B / Moondream local System 1)
     - 32GB+ Unified Memory: Holo3-35B-A3B (3B active MoE)

4. Grant macOS TCC permissions when prompted (or from the Menu Bar popover):
   - System Settings -> Privacy & Security -> Screen Recording
   - System Settings -> Privacy & Security -> Accessibility
   - System Settings -> Privacy & Security -> Input Monitoring
   - System Settings -> Privacy & Security -> Microphone & Speech Recognition

IMPORTANT TCC CODE-SIGNING WARNING:
   Do NOT run raw 'xcodebuild' (or ad-hoc re-sign the app binary) AFTER granting
   Screen Recording, Accessibility, or Input Monitoring permissions. Raw CLI builds
   can change the code-signing CDHash / team signature, which silently invalidates
   macOS TCC grants and forces you to remove and re-add OpenSkydive in System Settings.
   Always rebuild and run from Xcode with the same Development Team selected.
================================================================================
EOF
