# OpenSkydive

Local-first macOS desktop automation and live voice/vision agent that controls any open app on a MacBook through a **3-tier System 0 / System 1 / System 2 latency funnel**, target-bound safety gates, privacy blackout filtering, and optional on-device Apple Silicon MLX inference.

---

## Architecture (System 0 / System 1 / System 2)

Every instruction flows through the fastest tier capable of executing it safely:

| Tier | Role | Latency & Cost | Components |
| :--- | :--- | :---: | :--- |
| **System 0 (Deterministic & Macros)** | Instant OS fast-path & compiled trajectory replay | **<50 ms · $0** | macOS `AXUIElement` tree, Apple Vision OCR, AppleScript/Shortcuts, and **Compiled Macros** (`macro_compiled`, zero tokens; still enforces target-bound safety confirmations). |
| **System 1 (Reflex & Grounding)** | Single forward-pass AX element picker, UI settle check, ambient/barge-in gate, safety triage, pixel box grounding | **150–450 ms · 0 output tokens** | **Cloud:** TypeSafe `jev-1.14`, `gemini-decision-1`, `gpt-6-luna-decision` (via OpenCode Go or direct API). **Local MLX:** `Qwen3-VL-2B` scorer + `Moondream` pixel pointing (`tier1_local_mlx`). |
| **System 2 (Planner & Batched CUA)** | Multi-step planning, form/email drafting, visual recovery, and batched action execution (2–5 actions/turn) | **450 ms – 1.8 s** | **Cloud:** DeepSeek V4.1 Flash (direct / Fireworks / OpenCode Go), Anthropic Claude Haiku/Sonnet 5.5, OpenAI ChatGPT SIWC, optional `claude -p` CLI worker. **Local MLX:** `Mage-VL-Cowork-4B` (16GB) or `Holo3-35B-A3B` (32GB+). |

### Built-in Guardrails & Live Feel
- **Continuous `SCStream` Frame-Diff & Auto-Settle:** Streams 4–8 FPS with pixel-tile diffing and triggers verification automatically when UI transitions settle.
- **Hands-Free Voice & Live Barge-In:** Push-to-Talk default (`Ctrl+Option`) with opt-in hands-free mode that rejects ambient speech, runs speculative partial-utterance prep, and aborts/pivots mid-flight on barge-in.
- **Target-Bound Safety Confirmations:** High-risk actions (Send Email, Delete, Payments, Credentials, Shell) pause with a SHA-256 target fingerprint bound to the active app and window title—including when replaying compiled macros.
- **Privacy Blackout (`SCContentFilter`):** Strips password managers (1Password, Keychain, Signal) and custom bundle IDs before pixels or AX nodes reach any model.
- **Instant Human Takeover:** Any untagged physical mouse move or keypress yields in `<5 ms`; double-tap `Esc` hard-aborts immediately.
- **Memory-Pressure Auto-Unload:** Monitors macOS `DispatchSourceMemoryPressure` and automatically unloads local MLX weights and falls back to cloud tiers under `warning`/`critical` RAM pressure, reloading when pressure returns to `normal`.

---

## Repository Layout

- `packages/protocol` — Shared Zod schemas and TypeScript protocol types (`@openskydive/protocol`)
- `packages/daemon` — Local Node/WebSocket daemon, 3-tier orchestrator, local-escalation controller, macro compiler, and Live Web Console (`packages/daemon/public/`)
- `packages/desktop-harness` — Linux/X11 Chrome CDP actuator, target apps suite (`/mail`, `/tasks`, `/canvas`, `/vault`), and M1/M2/M3 dogfood runners
- `macos-app` — Native Swift/AppKit/SwiftUI macOS menu bar app, floating command pill (`Ctrl+Space`), `SCStream` capture, `AXUIElement` + Vision OCR, `HIDActuator`, and transparent vector overlay canvas
- `local-mlx-sidecar` — Local Python MLX inference sidecar (`server.py` on port `4791`)
- `scripts/setup-mac.sh` — One-command macOS bootstrap and Xcode project generator
- `AGENTS.md` & `.context/` — Full cross-account continuity dossier (`HANDOFF.md`), Gauntlet Loop protocol & audit ledger (`GAUNTLET_LOOP.md`), and verified live Chrome dogfood reports (`dogfood-reports/m1..m3-report.json`)
- `docs/research/` — Primary architecture research (`skydive-architecture-review.md`) and decision-model / subscription / local MLX build plan (`openskydive-build-plan.md`)

---

## MacBook Quickstart

Requires **macOS 14.2+**, **Node.js 22+**, **pnpm**, and **Xcode** (with XcodeGen).

```bash
./scripts/setup-mac.sh --install-xcodegen
```

1. **Start the local daemon (Terminal 1):**
   ```bash
   pnpm daemon:start
   ```
   Open the Live Web Console at `http://127.0.0.1:4789`.

2. **Build and run the native macOS app in Xcode:**
   ```bash
   open macos-app/OpenSkydive.xcodeproj
   ```
   Select your Apple Development Signing Team under **Signing & Capabilities** and press `Cmd+R`.
   *(Important: Always rebuild from Xcode with the same signing team after granting TCC permissions—raw `xcodebuild` ad-hoc re-signing can invalidate Screen Recording, Accessibility, and Input Monitoring grants.)*

3. **(Optional) Start the Local Apple Silicon MLX Sidecar (Terminal 2):**
   ```bash
   pip install -r local-mlx-sidecar/requirements-mac.txt
   python3 local-mlx-sidecar/server.py --port 4791
   ```
   Then flip **Enable Local MLX Mode** in the macOS Menu Bar popover or Web Console (`Local & Macros` tab).
   - **16GB Unified Memory:** `Mage-VL-Cowork-4B` (recommended profile)
   - **32GB+ Unified Memory:** `Holo3-35B-A3B` (3B active MoE)

---

## Provider Setup

Configure credentials via environment variables, the macOS Menu Bar popover (stored in macOS Keychain), or the Web Console **Providers** tab (`POST /api/config`):

| Provider | Env Var / Auth | Best Role |
| :--- | :--- | :--- |
| **OpenCode Go** *(recommended starter)* | `OPENCODE_API_KEY` | Single key unlocking `jev-1.14`, `gemini-decision-1`, `DeepSeek V4.1 Flash`, `Claude Haiku 5.5`, plus live 5h/weekly/monthly quota meter (`/api/opencode/usage`). |
| **Claude Max / Ultra API Credits** | `ANTHROPIC_API_KEY` | High-accuracy System 2 CUA using included monthly Console API credits (Haiku 5.5 / Sonnet 5.5). Also detects local unmodified `claude` CLI for background coding tasks (`/api/worker/claude-cli`). |
| **OpenAI ChatGPT Plus / Pro (SIWC)** | Click **Sign in with ChatGPT (SIWC PKCE)** (`POST /api/siwc/start`) | Official PKCE loopback OAuth for System 2 planning & vision reasoning without separate API billing. |
| **DeepSeek V4.1 Flash** | `DEEPSEEK_API_KEY` or `FIREWORKS_API_KEY` | Ultra-cheap, low-latency open-weight vision planner (`DeepSeek-V4.1-Flash`). |
| **TypeSafe Direct / Gemini / OpenAI API** | `TYPESAFE_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY` | Optional direct provider overrides for System 1 or System 2. |
| **Local MLX Sidecar** | `LOCAL_MLX_URL=http://127.0.0.1:4791` | On-device System 1 & System 2 inference with automatic confidence-gated cloud escalation (`< 0.78`) and memory-pressure unload/reload. |

---

## Development, Testing & Dogfood Commands

Run from the repository root:

```bash
# Typecheck and build all workspace packages
pnpm typecheck
pnpm build

# Run unit and integration tests across all packages
pnpm test

# Start the daemon + Live Web Console on http://127.0.0.1:4789
pnpm daemon:start

# Run live Chrome end-to-end dogfood suites (writes reports & screenshots to /tmp/openskydive-dogfood/)
pnpm dogfood:m1   # Milestone 1: AX clicking, Canvas grounding, Safety gates, Privacy blackout, Takeover
pnpm dogfood:m2   # Milestone 2: 5 FPS frame-diff settle, Hands-free voice, Barge-in pivot, Overlays, Claude CLI
pnpm dogfood:m3   # Milestone 3: Live Python MLX sidecar, Confidence escalation, Memory pressure, <50ms Macros, Web Console M3
```
