# OpenSkydive — Full Project Context & Continuity Handoff

**Last Updated:** December 18, 2026  
**Canonical Standalone Repository:** `https://github.com/vindows/openskydive` (`main`)  
**Origin Monorepo PR:** `vindows/cloud-agents` -> branch `cursor/openskydive-build-5837` ([PR #18](https://github.com/vindows/cloud-agents/pull/18))  
**Status:** Milestones 1–3 built, Gauntlet-verified, and live-verified on real Apple Silicon macOS (`/Applications/OpenSkydive.app` stably signed with Developer ID Application + local daemon on `:4789`, `71/71` TS tests, `13/13` Python tests, live voice/vision/HID E2E passing).

---

## 1. Original User Goals & Input Progression

OpenSkydive evolved across four direct user turns:

1. **Research & Feasibility Review** (`docs/research/skydive-architecture-review.md`):
   - Analyze **OpenAI Skydive** (launched Dec 14, 2026; GPT-6.1 Terra continuous live video + raw audio streaming; macOS 26+ only; no window blackout zones).
   - Audit **Farza's `farzaa/clicky`** (MIT native Swift macOS app) as a starting shell: great `ScreenCaptureKit`, AppKit/CG coordinate mapping, Retina `NSBitmapImageRep` resizer, listen-only `CGEvent` hotkeys, and per-display transparent `NSPanel` overlays, but zero actuation, zero multi-step loop, zero `AXUIElement`, zero live video streaming, and zero safety kernel.
   - Evaluate 2026 open-weight computer-use models (`Holo3-35B-A3B`, `ScaleCUA-Qwen3.5-9B`, `Mage-VL-Cowork 4B`, `MAI-UI`, `MiniCPM-o 4.5`) and legal/ToS pathways for bringing existing Claude & Gemini subscriptions.
2. **Decision Models, Subscriptions & Fast Local MacBook Evaluation** (`docs/research/openskydive-build-plan.md`):
   - Evaluate System 1 single-forward-pass decision models (`jev-1.14`, `gemini-decision-1`, `gpt-6-luna-decision`) to eliminate 60–80% of slow generative LLM calls via the "AX-Choice Trick" and single-call reflex fan-out.
   - Evaluate **OpenCode Go** ($10/mo bundling all 3 decision models + DeepSeek V4.1 Flash + Claude Haiku 5.5 + `/v1/usage`), **DeepSeek V4.1 Flash** ($0.15–$0.30/M direct, 146–387ms on Fireworks Ultrafast), and **Apple Silicon MLX** fast local models (`Qwen3-VL-2B` 8-bit direct logprob scorer, `Moondream 3` 1-token point/box grounder, `Mage-VL-Cowork 4B` for 16GB Macs, `Holo3-35B-A3B` for 32GB+ Macs).
   - Design an opinionated 3-milestone MacBook-first architecture ("OS-First + System 1 Reflex + System 2 Burst").
3. **Full End-to-End Implementation via Gauntlet Loop & Live Dogfooding**:
   - Build Milestones 1, 2, and 3 completely using the **Gauntlet Loop** (Builder + independent fresh-context Blind Critic rounds per milestone; see `.context/GAUNTLET_LOOP.md`).
   - Test, run, and dogfood the live app end-to-end on real Chrome + X11.
4. **Full Git Persistence for Cross-Account Continuity**:
   - Persist all code, input research materials, build plans, Gauntlet Loop methodology & audit ledger, and dogfood verification reports directly in Git so work can resume seamlessly on a fresh account or dedicated standalone GitHub repository.

---

## 2. Complete Repository Map

```text
openskydive/
├── AGENTS.md                           # Auto-loaded cold-start rules & invariants for any agent
├── README.md                           # Quickstart, provider matrix, and dev/dogfood commands
├── .gitignore                          # Excludes node_modules/, dist/, __pycache__/, .build/, etc.
├── package.json / pnpm-workspace.yaml  # Monorepo root scripts (build, typecheck, test, daemon:start, dogfood:m1..m3)
├── .context/
│   ├── HANDOFF.md                      # This master continuity dossier
│   ├── GAUNTLET_LOOP.md                # Gauntlet Loop protocol + full M1/M2/M3 Blind Critic ledger
│   └── dogfood-reports/                # Verified live Chrome dogfood JSON outputs (m1/m2/m3)
├── docs/
│   ├── research/
│   │   ├── skydive-architecture-review.md  # Phase 1 research (OpenAI Skydive, Clicky audit, models, ToS)
│   │   ├── openskydive-build-plan.md       # Phase 2 research (Decision models, OpenCode Go, MLX, M1-M3 plan)
│   │   └── telemetry-request-actions.md    # Live macOS telemetry audit (requests vs. routing vs. actions)
│   └── artifacts/                          # Floating pill & M3 Web Console reference screenshots
├── packages/
│   ├── protocol/                       # @openskydive/protocol — canonical Zod schemas & TS types
│   │   ├── src/index.ts
│   │   └── tests/protocol.test.ts      # 6 tests
│   ├── daemon/                         # @openskydive/daemon — HTTP+WS control plane (127.0.0.1:4789)
│   │   ├── src/
│   │   │   ├── config.ts               # Env + runtime config + redacted secrets manager
│   │   │   ├── server.ts               # HTTP REST API + WebSocket server + static Web Console
│   │   │   ├── engine/
│   │   │   │   ├── tier0.ts            # Layer 0 deterministic AX / OCR / shortcut matcher
│   │   │   │   ├── safety.ts           # Pre-action Safety Firewall + target-bound confirmation + Privacy Blackout
│   │   │   │   ├── orchestrator.ts     # 3-tier observe-act-verify loop + macro fast-path + turn cancellation
│   │   │   │   ├── frame-stream.ts     # M2: continuous frame-diff ring buffer & auto-settle
│   │   │   │   ├── voice-stream.ts     # M2: rolling transcript, ambient rejection, speculative prep, barge-in
│   │   │   │   ├── annotations.ts      # M2: vector overlay manager + progressive checklists
│   │   │   │   ├── escape-hatches.ts   # M2: CDP / AppleScript / unmodified `claude -p` worker bridge
│   │   │   │   ├── local-escalation.ts # M3: confidence escalation, 30s cooldown latch, RAM watchdog
│   │   │   │   └── macro-compiler.ts   # M3: trajectory-to-macro auto-compiler & app-scoped matcher
│   │   │   └── providers/
│   │   │       ├── decision.ts         # System 1: Jev 1.14, Gemini Decision 1, GPT-6 Luna, OpenCode Go, Local MLX, Local Heuristic
│   │   │       ├── planner.ts          # System 2: DeepSeek V4.1 Flash, Claude 5.5 CUA, Gemini CUA, OpenAI SIWC, Local MLX CUA, Local Deterministic
│   │   │       └── openai-siwc.ts      # Official OpenAI Sign-In with ChatGPT PKCE loopback OAuth
│   │   ├── public/                     # Self-contained Live Web Console (index.html, styles.css, app.js)
│   │   └── tests/                      # 51 tests across 7 test suites
│   └── desktop-harness/                # @openskydive/desktop-harness — Linux X11 + real Chrome CDP harness
│       └── src/
│           ├── target-apps-server.ts   # Realistic local target apps (/tasks, /mail, /canvas, /vault)
│           ├── cdp-client.ts           # Minimal zero-dep Chrome DevTools Protocol client
│           ├── harness-client.ts       # WebSocket/HTTP harness client connecting Chrome to daemon
│           ├── dogfood-m1.ts           # M1 live Chrome dogfood suite (6 scenarios)
│           ├── dogfood-m2.ts           # M2 live Chrome dogfood suite (5 scenarios)
│           └── dogfood-m3.ts           # M3 live Chrome dogfood suite (5 scenarios)
├── local-mlx-sidecar/                  # M3: Zero-dep Python 3.12 MLX sidecar (127.0.0.1:4791)
│   ├── server.py                       # ThreadingHTTPServer (/health, /v1/systemone, /v1/chat/completions, /v1/unload, /v1/reload)
│   ├── mlx_backends.py                 # Apple Silicon MLX hooks + deterministic CPU reference backend
│   ├── requirements-mac.txt            # Optional macOS Apple Silicon deps (mlx, mlx-vlm, moondream, pillow)
│   └── tests/test_sidecar.py           # 13 unittest integration & hardware-profile tests
├── macos-app/                          # Native macOS 14.2+ Swift 5.9 SwiftUI/AppKit shell
│   ├── Package.swift / project.yml     # SwiftPM + XcodeGen project spec
│   ├── Resources/                      # Info.plist + OpenSkydive.entitlements
│   └── Sources/OpenSkydive/            # 15 Swift files (SCStream, HIDActuator, AXTree, OCR, Overlay, Pill, MenuBar, Keychain, IPC, Takeover, Voice, Blackout)
└── scripts/
    └── setup-mac.sh                    # One-command macOS bootstrap & XcodeGen launcher
```

---

## 3. Key Architectural & Compliance Decisions (Why Things Are Built This Way)

1. **Strict ToS Compliance for Subscriptions:**
   - Claude OAuth spoofing (`claude.ai` OAuth / `setup-token`) and Gemini CLI / Antigravity OAuth are actively banned/blocked as of late 2026. OpenSkydive **only** uses sanctioned pathways: Claude Max/Ultra/Team monthly API credits (`ANTHROPIC_API_KEY` + `computer_toolset_20260801`), Google AI Pro/Ultra monthly API credits (`GEMINI_API_KEY`), OpenCode Go (`OPENCODE_API_KEY`), OpenAI official SIWC PKCE OAuth (`dynamic_agent_client`), and an optional unmodified local `claude -p` worker (stripping `ANTHROPIC_API_KEY` from child env, never reading `~/.claude/.credentials.json`).
2. **System 1 Confidence Gating (Fixed in M3 Critic Round 3):**
   - `ReflexResultSchema` carries an explicit `recommendedTierConfidence` (populated from `tierAns.confidence` in `LocalMlxDecisionProvider`).
   - `LocalEscalationController.shouldEscalateDecision()` gates on `recommendedTierConfidence`, `selectedAxConfidence`, and `box.confidence` (`< 0.78`), **NOT** on raw `addressedToAgent` or `uiSettled` probabilities (which legitimately drop to `0.08–0.22` during ambient speech or UI animation without indicating model uncertainty).
   - Consecutive local failure latching (`maxConsecutiveFailures = 2`) has a `30_000 ms` cooldown so local models automatically half-open retry after transient sidecar hiccups instead of staying permanently disabled.
3. **Target-Bound Safety Firewall & Macros:**
   - Every risky action (`external_comm`, `destructive_delete`, `financial`, `credentials`, `shell_exec`) pauses with a SHA-256 `targetFingerprint` bound to `activeAppBundleId` + `activeWindowTitle` + target node/coordinates. Focus drift before approval immediately aborts the action.
   - Compiled macros (`MacroCompiler`) run at Step 0 in `<50ms` at `$0` token cost, **still route every single step through `SafetyEngine`**, and refuse to match when `queryBundle && macroBundle && queryBundle !== macroBundle` (preventing cross-app hardcoded coordinate misfires).
4. **Pure-Local Verifiability:**
   - All 60 TypeScript tests, 13 Python sidecar tests, and 16 live Chrome dogfood scenarios pass with **zero cloud API keys set**, using the built-in local deterministic/heuristic providers and the local Python sidecar's CPU reference backend.

---

## 4. Verified Baseline & Exact Commands

All commands run from the repository root:

```bash
# 1. Build, typecheck, and run all 60 TypeScript tests
pnpm -r build && pnpm -r typecheck && pnpm -r test

# 2. Run all 13 Python MLX sidecar tests
python3 -m unittest discover -s local-mlx-sidecar/tests -v

# 3. Run all 16 live X11 + real Chrome dogfood scenarios (pure-local mode)
env -u OPENCODE_GO_API_KEY -u TYPESAFE_API_KEY -u DEEPSEEK_API_KEY \
    -u ANTHROPIC_API_KEY -u OPENAI_API_KEY -u GEMINI_API_KEY \
    bash -lc 'set -e; pnpm dogfood:m1; pnpm dogfood:m2; pnpm dogfood:m3'

# 4. Run the daemon + Live Web Console manually
pnpm daemon:start
# -> http://127.0.0.1:4789
```

**Latest Verified Numbers (Dec 15, 2026):**
- TypeScript tests: `60/60` (`protocol` 6/6, `daemon` 51/51, `desktop-harness` 3/3)
- Python sidecar tests: `13/13`
- Live Chrome dogfood: M1 `6/6`, M2 `5/5`, M3 `5/5` (`6.15 ms` macro replay latency, `0` spurious escalations, `0` leaked processes)

---

## 5. Remaining Next Steps (Real Hardware & Standalone Repo)

When resuming on a MacBook or a fresh agent account:

1. **Migrate to a Dedicated Standalone GitHub Repo (when created):**
   Once a new empty GitHub repo (e.g., `https://github.com/<user>/openskydive.git`) is created, either push a clean subtree split from `vindows/cloud-agents`:
   ```bash
   git checkout cursor/openskydive-build-5837
   git subtree split --prefix=openskydive -b openskydive-standalone
   git remote add openskydive https://github.com/<user>/openskydive.git
   git push -u openskydive openskydive-standalone:main
   ```
   Or copy `openskydive/` as the root of the new repository. Every file needed for 100% continuity lives inside `openskydive/`.
2. **Real macOS 14.2+ Xcode Build & TCC Verification:**
   - Linux cannot run `swiftc` against AppKit/ScreenCaptureKit, so `openskydive/macos-app/` was statically and contract-audited on Linux.
   - Run `./scripts/setup-mac.sh --install-xcodegen` on a MacBook, open `macos-app/OpenSkydive.xcodeproj`, select your Apple Development Signing Team, press `Cmd+R`, and fix any Swift 5.9/6 compiler or SDK signature mismatches (e.g., macOS 14.2 vs. 15/26 `ScreenCaptureKit` API diffs).
   - Grant Screen Recording, Accessibility, Input Monitoring, and Microphone TCC permissions and verify live `AXUIElement` extraction (including `AXManualAccessibility = true` on Chrome/Slack/Cursor), `SCContentFilter` 1Password blackout, synthetic `CGEvent` clicking, and `<5ms` physical human-takeover yield.
3. **Real Apple Silicon MLX Model Weight Verification:**
   - Install `pip install -r local-mlx-sidecar/requirements-mac.txt` on an Apple Silicon Mac (16GB or 32GB+ Unified Memory).
   - Start `python3 local-mlx-sidecar/server.py --port 4791` and benchmark actual wall-clock latency of `Qwen3-VL-2B` 8-bit single-token logprob scoring, `Moondream 3` pointing, and `Mage-VL-Cowork-4B` / `Holo3-35B-A3B` CUA generation.
4. **Live Cloud Provider Smoke Tests:**
   - Test `OPENCODE_API_KEY` (OpenCode Go `jev-1.14` + `gemini-decision-1` + `DeepSeek V4.1 Flash` + `/v1/usage`), `ANTHROPIC_API_KEY` (`computer_toolset_20260801`), `DEEPSEEK_API_KEY` / `FIREWORKS_API_KEY`, and OpenAI SIWC PKCE loopback login (`POST /api/siwc/start`) against live APIs.
5. **Optional M4 Enhancements:**
   - Persistent disk storage for compiled macros (`~/.openskydive/macros.json`) + user macro editing UI.
   - Local `Silero VAD` + `Parakeet/Whisper-v3-turbo MLX` + `Kokoro TTS` audio pipeline inside the macOS shell or sidecar.
   - Windows/Linux native thin shells reusing `@openskydive/daemon`.
