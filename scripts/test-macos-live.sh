#!/usr/bin/env bash
# OpenSkydive Live macOS End-to-End Verification Battery
# Runs against the live local daemon (http://127.0.0.1:4789) + running /Applications/OpenSkydive.app
# Tests:
#   1. Daemon health, macOS actuator connection, permissions & configured providers
#   2. Live screen snapshot (non-OpenSkydive active app, AX nodes, screenshot)
#   3. App launch ("Can you open the Apple reminders app?") + macOS frontmost verification
#   4. Browser URL open + scroll without false human-takeover aborts
#   5. Visual question ("What do you see on the screen?") -> must NOT click anything & checks cloud AI auth
#   6. Full /api/telemetry/summary diagnostic report
set -euo pipefail

DAEMON_URL="${OPENSKYDIVE_DAEMON_URL:-http://127.0.0.1:4789}"
FAILURES=0

pass() { printf "  [PASS] %s\n" "$1"; }
fail() { printf "  [FAIL] %s\n" "$1"; FAILURES=$((FAILURES + 1)); }
info() { printf "  [INFO] %s\n" "$1"; }

echo "=== OpenSkydive Live macOS E2E Test Battery ($DAEMON_URL) ==="

# 1. Health & Status
HEALTH=$(curl -sf "$DAEMON_URL/health" || true)
if [[ -z "$HEALTH" ]]; then
  fail "Daemon unreachable at $DAEMON_URL/health"
  exit 1
fi
pass "Daemon reachable at $DAEMON_URL"

STATUS_JSON=$(curl -sf "$DAEMON_URL/api/status")
CONFIG_JSON=$(curl -sf "$DAEMON_URL/api/config")

ACTUATOR_OK=$(node -e '
const s = JSON.parse(process.argv[1]);
const clients = Array.isArray(s.clients) ? s.clients : [];
const act = clients.find(c => c.role === "actuator");
console.log(act ? (act.clientName || act.id) : "");
' "$STATUS_JSON")

if [[ -n "$ACTUATOR_OK" ]]; then
  pass "macOS actuator connected ($ACTUATOR_OK)"
else
  fail "No macOS actuator connected to daemon (is /Applications/OpenSkydive.app running?)"
fi

CONFIGURED_PROVIDERS=$(node -e '
const c = JSON.parse(process.argv[1]);
const p = c.providers || {};
const active = Object.entries(p).filter(([, v]) => v && v.configured).map(([k]) => k);
console.log(active.join(", "));
' "$CONFIG_JSON")
info "Configured providers: ${CONFIGURED_PROVIDERS:-NONE}"

# Preserve existing traces by default; pass --clear-traces or OPENSKYDIVE_CLEAR_TRACES=1 to reset.
if [[ "${1:-}" == "--clear-traces" || "${OPENSKYDIVE_CLEAR_TRACES:-0}" == "1" ]]; then
  curl -sf -X DELETE "$DAEMON_URL/api/telemetry/traces" >/dev/null || true
fi

# 2. Test App Launch ("Can you open the Apple reminders app?")
echo ""
echo "--- Test 1: Polite App Launch (Reminders) ---"
APP_RES=$(curl -sf -X POST "$DAEMON_URL/api/instruct" \
  -H "Content-Type: application/json" \
  -d '{"text":"Can you open the Apple reminders app?","source":"voice","wait":true,"maxSteps":4}')
info "Daemon response: $(echo "$APP_RES" | head -c 300)"
sleep 1.2
FRONT_APP=$(osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true' 2>/dev/null || echo "")
if [[ "$FRONT_APP" == "Reminders" ]]; then
  pass "Reminders launched and is frontmost"
else
  fail "Expected frontmost app 'Reminders', got '${FRONT_APP:-unknown}'"
fi

# 3. Test Browser Navigation + Scroll (open example.com, verify no self-takeover abort)
echo ""
echo "--- Test 2: Open URL + Scroll (No Self-Takeover Abort) ---"
URL_RES=$(curl -sf -X POST "$DAEMON_URL/api/instruct" \
  -H "Content-Type: application/json" \
  -d '{"text":"go to https://example.com","source":"voice","wait":true,"maxSteps":4}')
info "Open URL response: $(echo "$URL_RES" | head -c 300)"
sleep 1.5
SCROLL_RES=$(curl -sf -X POST "$DAEMON_URL/api/instruct" \
  -H "Content-Type: application/json" \
  -d '{"text":"scroll down","source":"voice","wait":true,"maxSteps":4}')
SCROLL_STATUS=$(node -e 'const r = JSON.parse(process.argv[1]); console.log(r.turn?.status || r.status || "");' "$SCROLL_RES")
if [[ "$SCROLL_STATUS" == "completed" ]]; then
  pass "Scroll completed cleanly without takeover abort"
else
  fail "Scroll returned status '$SCROLL_STATUS': $(echo "$SCROLL_RES" | head -c 240)"
fi

# 4. Test Visual Question ("What do you see on the screen?")
echo ""
echo "--- Test 3: Visual Question (Must NOT click, checks cloud vision AI) ---"
VISION_RES=$(curl -sf -X POST "$DAEMON_URL/api/instruct" \
  -H "Content-Type: application/json" \
  -d '{"text":"What do you see on the screen?","source":"voice","wait":true,"maxSteps":4}')
VISION_SUMMARY=$(node -e 'const r = JSON.parse(process.argv[1]); console.log(r.turn?.summary || r.summary || "");' "$VISION_RES")
info "Vision summary: $VISION_SUMMARY"

if echo "$VISION_SUMMARY" | grep -qiE '^Clicked '; then
  fail "Visual question falsely triggered a click: $VISION_SUMMARY"
elif echo "$VISION_SUMMARY" | grep -qiE 'HTTP 401|HTTP 403|HTTP 404|Cloud AI provider error'; then
  fail "Cloud AI provider error during visual question: $VISION_SUMMARY"
elif [[ -n "$VISION_SUMMARY" ]]; then
  pass "Visual question answered without clicking"
else
  fail "Empty visual question response"
fi

# 5. Live Snapshot & Telemetry Summary Check
echo ""
echo "--- Test 4: Live Snapshot & Telemetry Audit ---"
SNAP_JSON=$(curl -sf "$DAEMON_URL/api/snapshot")
SNAP_CHECK=$(node -e '
const d = JSON.parse(process.argv[1]);
const s = d.snapshot;
if (!s) { console.log("MISSING"); process.exit(0); }
console.log(JSON.stringify({
  activeApp: s.activeAppName,
  bundleId: s.activeAppBundleId,
  axNodes: Array.isArray(s.axNodes) ? s.axNodes.length : 0,
  imageBytes: s.imageBase64 ? s.imageBase64.length : 0,
  displayId: s.display?.id
}));
' "$SNAP_JSON")
info "Latest snapshot: $SNAP_CHECK"
if echo "$SNAP_CHECK" | grep -q '"activeApp":"OpenSkydive"'; then
  fail "Snapshot self-targeted OpenSkydive!"
elif [[ "$SNAP_CHECK" == "MISSING" ]]; then
  fail "No screen snapshot available on daemon"
else
  pass "Snapshot captured non-OpenSkydive target window"
fi

SUMMARY_JSON=$(curl -sf "$DAEMON_URL/api/telemetry/summary?turns=10")
echo ""
echo "--- Debug Telemetry Summary (/api/telemetry/summary) ---"
node -e '
const s = JSON.parse(process.argv[1]);
console.log(JSON.stringify({
  enabled: s.enabled,
  traceFile: s.traceFile,
  bufferedEvents: s.bufferedEvents,
  errorCount: s.errorCount,
  providerStats: s.providerStats,
  recentTurns: (s.recentTurns || []).map(t => ({
    turnId: t.turnId,
    instruction: t.instruction,
    activeApp: t.activeApp,
    status: t.status,
    durationMs: t.durationMs,
    summary: t.summary,
    errorCount: t.errorCount,
    spanKinds: (t.spans || []).map(sp => `${sp.kind}:${sp.name}[${sp.status}]${sp.error ? "(" + sp.error + ")" : ""}`)
  })),
  recentClientEvents: (s.recentClientEvents || []).slice(-10).map(e => ({
    kind: e.kind, name: e.name, status: e.status, attrs: e.attributes, error: e.error
  }))
}, null, 2));
' "$SUMMARY_JSON"

echo ""
if [[ "$FAILURES" -eq 0 ]]; then
  echo "=== ALL LIVE MACOS E2E CHECKS PASSED ==="
  exit 0
else
  echo "=== $FAILURES CHECK(S) FAILED ==="
  exit 1
fi
