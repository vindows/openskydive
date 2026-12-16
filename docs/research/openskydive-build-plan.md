# OpenSkydive v1: Decision Models, Subscriptions, Fast Local VLMs & Opinionated MacBook Build Plan

**Date:** December 15, 2026  
**Related Document:** `./skydive-architecture-review.md`  
**Target:** Build a fast, local-first macOS v1 that controls **any open app or window on a MacBook** using existing subscriptions (OpenCode Go, OpenAI ChatGPT, Claude Max/Ultra) and ultra-cheap open models (DeepSeek V4.1 Flash), with a concrete migration path to genuinely fast local Apple Silicon models.

---

## 1. Evaluating Decision Models (TypeSafe Jev, Gemini Decision 1, OpenAI Decisions API) for Live-Stream Speed

**Verdict: Strongly YES — use a System 1 decision model on the live stream, *not* to replace your planner, but to eliminate 60–80% of slow generative LLM calls.**

### Why Decision Models Cut Latency Dramatically
Standard VLMs burn 1.5–4+ seconds generating prose/JSON token-by-token just to decide *"did the page finish loading?"* or *"which button is Submit?"*. Decision models ("System 1" models) run a **single forward pass (prefill only, zero output tokens)** and return calibrated probabilities for typed questions (`noul` yes/no, `choice` pick-from-menu, `score` rubric, and `box` normalized coordinates). Better yet, they support **speculative fan-out**: you send the current screen/audio state **once** and evaluate 5–100 parallel checks in nearly flat wall-clock time.

### Head-to-Head Comparison (Measured, Late 2026)

| Model | Modalities | Typed Outputs | Price (Input / Output) | Measured Latency | Best Role in OpenSkydive | Key Caveats |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **TypeSafe `jev-1.14`** | Text, PNG/JPEG images (`TypeSafe-Danger-Zone-Images: true`) | `noul`, `choice`, `score`, **`box`** (`top/bottom/left/right` 0–1 + confidence) | **$0.042 / 1M** · **$0 output** | **269 ms** median text (**388 ms p95, 526 ms p99**); **~440 ms** median single photo | **Fastest, tightest-tail AX element picker, state verifier, safety gate, and fallback visual `box` localizer** | Images & `box` are marked experimental ("danger zone"); `box` has no "not found" state (must pair with a `noul` existence check in the same call); no audio/video yet. |
| **Google `gemini-decision-1`** | **Text, images, raw audio, video clips, PDFs** | `noul`, `choice`, `score` (up to **1,000** parallel questions/call) | **$0.10 / 1M** · **$0 output** | 150–250 ms claimed; **323–399 ms** measured (1–100 text checks); **600–900 ms** on 1–8s audio+video clips; **770–1,229 ms** inline images | **Best live audio+video watcher** (ambient speech filtering, barge-in detection, multimodal screen+mic checks without separate ASR) | No `box` coordinate primitive; slight non-determinism on repeated video calls. |
| **OpenAI `gpt-6-luna-decision`** (`POST /v1/decisions`) | Text, images, audio, video, JSON + native GPT-Live integration | `predicate`, `choice`, `score` (up to 400 questions/call) | **$0.10 / 1M** (≤272K) · **$0.01/M cached** · **$0 output** | **230–309 ms** median text; **310–870 ms** single image; **584 ms p95 / 1,469 ms p99** | Strong if already on OpenAI API with heavy prompt-cache reuse | **2.8× worse p99 tail latency** than Jev (1,469 ms vs 526 ms); no `box` primitive; not included in ChatGPT consumer SIWC plan. |

### The 3 Killer Ways OpenSkydive Should Use Decision Models

1. **The "AX-Choice Trick" (Replacing Slow Pixel Grounding with 250–450 ms `choice` Picks):**
   On macOS, `AXUIElement` already knows the exact `(x, y, w, h)` bounding boxes of 90% of controls in native and Electron apps. Instead of asking a 3-second VLM to guess pixel coordinates, OpenSkydive passes a compact list of the active window's interactive AX nodes (e.g., `["0: Search bar", "1: Compose", "2: Send", ...]`) plus a low-res screenshot to **Jev 1.14** as a single `choice` question. Jev returns the winning element index + calibrated probability in **~250–450 ms**. If confidence ≥ `0.85`, OpenSkydive clicks the exact OS bounding box immediately; if `< 0.85`, it escalates to System 2.
2. **Single-Call Live-Stream Reflex Fan-Out (1 Round Trip = 6–8 Decisions):**
   On every significant screen-diff or 1–2s rolling audio chunk, fire **one** parallel decision call (`gemini-decision-1` for audio+screen, or `jev-1.14` for screen+AX):
   - `addressed_to_agent` (`noul`): Is the user speaking to OpenSkydive or someone else in the room?
   - `user_interrupted` (`noul`): Did the user say stop, undo, or pivot?
   - `ui_settled` (`noul`): Is the target app done loading/animating?
   - `step_succeeded` (`noul`): Did the previous action produce the expected UI state?
   - `needs_confirmation` (`noul`): Is the next click/action destructive, financial, credential-sensitive, or sending external comms?
   - `execution_tier` (`choice`): `["ax_direct_click", "keyboard_shortcut", "shell_or_applescript", "visual_ground_box", "system2_planner", "spoken_answer_only"]`
   - *(Optional on Jev 1.14 for canvas/non-AX UIs)* `target_visible` (`noul`) + `target_box` (`box`): Locate a canvas element (Figma/Premiere/game) in the same ~440 ms pass.
3. **Where Decision Models Do *Not* Work:**
   Decision models generate **zero text**. They cannot draft an email, write a complex command, synthesize a multi-step plan across unfamiliar apps, or type dynamic content. Treat them strictly as **System 1 (fast reflexes, routing, verification, element picking, safety gating)** paired with a **System 2 generative executor**.

---

## 2. Subscriptions & Cheap Open Models: Best Ways to Power v1

### A. The Surprise Winner for v1: OpenCode Go ($10/mo) / Go Plus ($40/mo)
*(Note: OpenCode Black was retired in Oct 2026 and redirects to Go; OpenCode Zen was renamed OpenCode Console for pay-as-you-go at 0% markup.)*

**OpenCode Go is extraordinarily well-suited for OpenSkydive v1:**
- **Explicitly permits third-party agents** via `https://opencode.ai/inference/go/...` (just identify with a custom `User-Agent` and send a stable `x-opencode-session` header; decision endpoints don't even require the session header).
- **One $10/mo (or $40/mo Go Plus) API key unlocks the entire stack:**
  - **All three decision models** at list price with $0 output tokens: `jev-1.14` ($0.042/M), `gemini-decision-1` ($0.10/M), and `gpt-6-luna-decision` ($0.10/M) via `/systemone/v1/systemone` and `/openai/v1/decisions`.
  - **DeepSeek V4.1 Flash** (vision-capable, 0-day ZDR via OpenCode's DeepSeek agreement through Dec 31, 2026 — just enable *Global* under Workspace Privacy → Regions) + **DeepSeek V4 Pro**.
  - **Claude Haiku 5.5**, **Qwen3.8 Max / Flash**, **Qwen4 Max**, **Kimi K3.1 Pro**, **GLM-5.4**, plus free fallback models (`Beam`, `MiniMax M3.1 Flash`) if you hit your 5-hour/weekly/monthly cap.
  - Built-in `/v1/usage` meter API so OpenSkydive's pill UI can display remaining 5-hour/weekly/monthly quota natively.

### B. Existing Subscriptions (OpenAI & Claude)

| Subscription You Already Have | Can OpenSkydive v1 Use It Legally? | Mechanism | Best Role in OpenSkydive |
| :--- | :--- | :--- | :--- |
| **ChatGPT Plus / Pro** | **Yes (Official Preview)** | **Sign in with ChatGPT (SIWC)** open-source PKCE OAuth (`dynamic_agent_client` -> `api.openai.com/v1/responses`) | **System 2 Planner & Vision Reasoning** (supports streaming text + images; excludes hosted `computer_use`, `Decisions API`, and audio/video). |
| **Claude Max ($100/mo API credit) / Ultra ($200/mo) / Team** | **Yes (100% Sanctioned)** | Claim included monthly **Claude API credits** on Console (no card needed) -> standard API key | **Highest-accuracy System 2 CUA** (`computer_toolset_20260801` + `browser_toolset_20260801`): Haiku 5.5 = **$0.03/50 steps**, Sonnet 5.5 = $0.50/50 steps, Opus 5.5 = 81.8% OSWorld 2.1. |
| **Claude Pro ($20/mo)** | **Narrowly (CLI only, no OAuth)** | Spawn user's unmodified local `claude -p --output-format stream-json` (user logs in via `claude auth login`; app never reads tokens) | **Background coding/terminal worker ONLY** — too slow/heavy for interactive GUI clicking. Never build Claude.ai OAuth spoofing (banned & blocked). |
| **Google AI Pro ($10/mo credit) / Ultra ($40–$100/mo credit)** | **Yes (API credits)** | Claim monthly Gemini API credits in AI Studio ($5 Prepay deposit) -> paid API key | Unlocks `gemini-decision-1`, `gemini-3.8-live` (WS audio+video), and `gemini-3.8-flash` computer use. (Do not use banned Gemini CLI / Antigravity OAuth.) |

### C. Ultra-Cheap & Ultra-Fast Open-Source Cloud Inference: DeepSeek V4.1 Flash & Fast Hosts
- **DeepSeek V4.1 Flash (`deepseek-flash`, serving `DeepSeek-V4.1-Flash-1214`):**
  - **Supports native Vision** (auto-resizes and **caps every image at 1,024 tokens**!), 1M context, tool calls, JSON output, non-thinking fast mode, and both OpenAI and Anthropic API wire formats.
  - **Direct DeepSeek API pricing:** **$0.15/M input, $0.60/M output off-peak** ($0.30/$1.20 peak), **$0.003–$0.006/M cache hit**. One screenshot costs **$0.00015–$0.00031**!
  - **Speed upgrade when latency matters more than minimum cost:**
    - **Fireworks AI Ultrafast (`DeepSeek-V4.1-Flash`):** **146–387 ms latency, 590–978 tok/s** ($0.375/$1.50 on 1214) — produces a 40-token batched action JSON in **~200–450 ms total**!
    - **Together AI (`DeepSeek-V4.1-Flash`):** **225 ms latency, 214 tok/s** ($0.30/$1.20).
    - **Cerebras (`qwen3-vl-30b-a3b-fp8`):** **190 ms latency**, $0.15/$0.60 — blazingly fast open-weight vision!

---

## 3. Fast Local Models on a MacBook: Separating Myth from Reality

Your intuition that local models are slow is **accurate for naive VLM chat loops** (e.g., running `Qwen3-VL-8B` or `MAI-UI-2B` through `vllm-mlx` to output long chain-of-thought JSON takes **5.9–9.4 seconds** per frame — unusable for Skydive).

**However, local MacBook models *are* fast (<250 ms – 1.0 s) if you use Apple Silicon MLX (never `llama.cpp`/`clip.cpp`, which is 30–40% slower on ViT encode) and restrict each local model to a tiny, bounded output:**

| Local Tier | Model / Framework | Footprint (RAM) | Measured Apple Silicon Speed | Exact Role on MacBook |
| :--- | :--- | :---: | :--- | :--- |
| **Native OS / ANE (No LLM)** | **macOS `AXUIElement`** + **Apple Vision (`VNRecognizeTextRequest`)** | <50 MB | **15–50 ms** | Exact bounding boxes for UI elements & on-screen text (0 tokens, 0 GPU contention). |
| **Local Visual Gate** | **SigLIP2** (CoreML / MLX) | ~0.5 GB | **20–80 ms** | Fast local frame-state classification & change detection before waking cloud/heavy models. |
| **Fastest Local Pixel Grounder** | **Moondream 3 / Moondream 2** (MLX 4-bit; dedicated 1-token x/y grounding tokens) | ~1.1–3.7 GB | **76–95 ms encode**, 35–78+ tok/s (**~150–250 ms** total for `point`/`detect`!) | **Instant local `(x, y)` click pointing** on canvas apps, icons, and web elements without cloud RTT. |
| **Fastest Local System 1 Scorer** | **Qwen3-VL-2B** (MLX 8-bit direct logprob scoring, e.g., Glance Speedlab approach) | ~2.2 GB | **211–260 ms p50** per fresh frame (M5 32GB) | **Drop-in offline replacement for Jev / Decisions API** (yes/no & choice probabilities without text decoding). |
| **Fast Local Hybrid GUI+Shell CUA** | **Mage-VL-Cowork (4B)** (MLX 4-bit) or **Qwen3-VL-4B / Gemma 4 E2B** | ~2.5–3.1 GB | **335–870 ms prefill**, 52–79 tok/s (**~550 ms–1.1 s** for 15-tok action) | **Best 16GB-MacBook offline CUA** (`Mage-VL-Cowork` hits **66.0% OSWorld-Verified** & natively mixes GUI + bash!). |
| **Local Heavyweight MoE CUA (32GB+ Mac)** | **Holo3-35B-A3B** (Apache-2.0, Qwen3.5-35B-A3B, **3B active**) | ~20 GB (4-bit) | **~730 ms prefill, ~158 tok/s decode** (M5 Max 30B-A3B ref) | Near-frontier offline desktop agent (**77.8%–80.4% OSWorld-Verified**) on 32–64GB MacBook Pros. |
| **Local Voice I/O** | **Silero VAD** + **Whisper-v3-turbo / Parakeet MLX** + **Kokoro TTS** | ~1–1.5 GB | **<150 ms** STT finalize, **<100 ms** TTS TTFA | Eliminates AssemblyAI/ElevenLabs cloud round-trips and API fees completely. |

**Bottom line on local vs. cloud:** Do **not** start v1 purely local — you will fight MLX model quirks and MacBook thermal/RAM limits before proving the UX. Instead, ship v1 with **local OS/AX/OCR + ultra-fast cloud System 1/2 (OpenCode Go / DeepSeek / OpenAI SIWC / Claude credits)**, and slot in local MLX `Moondream 3` + `Qwen3-VL-2B` scorer + `Mage-VL-Cowork 4B` behind the exact same interfaces in v1.5/v2!

---

## 4. Opinionated Architecture & Build Plan for OpenSkydive v1 (MacBook-First)

### 4.1 Core Architectural Thesis: "OS-First + System 1 Reflex + System 2 Burst"
To feel Skydive-fast on a MacBook without owning OpenAI's custom streaming cluster, OpenSkydive executes every user request through a strict **latency funnel**:

```text
User Voice / Text (Ctrl+Space or Ctrl+Option)
   │
   ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ LAYER 0: macOS Native Sensor & Fast-Path (15–50 ms · Local · $0)        │
│ • SCStream continuous frame buffer (only emits on pixel-diff settle)    │
│ • SCContentFilter Privacy Blackout (excludes 1Password, Keychain, etc.) │
│ • Frontmost App AXUIElement tree (elements + exact OS bounding boxes)   │
│ • Apple Vision OCR fallback (text → bounding box)                       │
│ • Deterministic match: App switch, Shortcut, AppleScript, exact AX hit  │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ (if judgment or visual check needed)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ LAYER 1: System 1 Decision Engine (250–450 ms · 0 output tokens)        │
│ • Default v1: TypeSafe jev-1.14 (AX choice + state verify + box + gate) │
│   OR gemini-decision-1 (rolling audio+screen intent / barge-in watch)   │
│   — both accessed via one $10/mo OpenCode Go key (or direct API key)    │
│ • Local v1.5 swap: MLX Qwen3-VL-2B logprob scorer + Moondream 3 point   │
│ • Output: {action_tier, ax_element_id, box, ui_settled, is_risky, conf} │
│   → If confidence ≥ 0.85 & simple action: EXECUTE IMMEDIATELY (<500ms!) │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ (if multi-step plan, typing, or low conf)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ LAYER 2: System 2 Fast Planner & Batched Executor (450 ms – 1.8 s)      │
│ • Default v1 (Open/Cheap): DeepSeek V4.1 Flash (non-thinking fast mode; │
│   via OpenCode Go, Direct API $0.15–$0.30/M, or Fireworks Ultrafast)    │
│ • Subscription Plug-ins:                                                │
│   - OpenAI ChatGPT Plus/Pro (official SIWC PKCE OAuth)                  │
│   - Claude Max/Ultra (included $100–200/mo Console API credits:         │
│     Haiku 5.5 for bursts, Sonnet 5.5 for hard recovery)                 │
│   - Optional unmodified `claude -p` worker for terminal/coding tasks    │
│ • Local v2 swap: Mage-VL-Cowork 4B (16GB Mac) / Holo3-35B-A3B (32GB+)   │
│ • Emits 2–5 batched actions (preferring AX IDs & shortcuts over pixels) │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ LOCAL SAFETY & ACTUATION KERNEL (Swift / CoreGraphics · <5 ms override) │
│ • Pre-action firewall: inspects AX role/title + URL + Jev risky score   │
│ • Target-bound confirmation toast before Send / Delete / Pay / Terminal │
│ • CGEvent injection with magic eventSourceUserData tag                  │
│ • Instant physical mouse/key yield (<5 ms) + Esc×2 hard panic stop      │
│ • Rich per-display transparent NSPanel overlay (cursor + annotations)   │
└─────────────────────────────────────────────────────────────────────────┘
```

### 4.2 Why This Specific Stack Wins
1. **Works on *anything* open on your MacBook:**
   - Native macOS apps (Mail, Finder, Notes, System Settings, Shortcuts, Xcode, Preview) -> **AXUIElement + Jev `choice`** gives sub-500 ms pixel-perfect clicks.
   - Browsers (Chrome, Arc, Safari) -> **AXUIElement + optional Chrome/Arc extension or CDP** + `DeepSeek V4.1 Flash` / `Claude browser_toolset` handles dynamic DOMs cheaply.
   - Electron apps (Slack, Notion, Discord, VS Code, Cursor, Linear) -> **`AXManualAccessibility` flag** (enabling Chromium accessibility tree on macOS) + Apple Vision OCR fallback.
   - Canvas / creative / games (Figma, Premiere, Illustrator, Photoshop, 2048) -> **`Jev 1.14 Box`** (440 ms) or local **`Moondream 3`** (200 ms) + **`DeepSeek V4.1 Flash` / `Claude Haiku 5.5`**.
   - Power workflows (file ops, git, bash, bulk edits) -> **Direct macOS shell / AppleScript / MCP tools** (and optional `claude -p` worker) instead of wasting clicks.
2. **Lowest Friction + Lowest Cost to Start:**
   - **Recommended starter setup:** **1× OpenCode Go ($10/mo)** API key gives you `jev-1.14`, `gemini-decision-1`, `DeepSeek V4.1 Flash`, `Claude Haiku 5.5`, and `Qwen3.8` under one roof, with zero credit-card sprawl.
   - **Already paying for ChatGPT Plus/Pro or Claude Max?** Connect ChatGPT via official **SIWC PKCE OAuth** or paste your **Claude Max Console API key** ($100/mo included credits) — OpenSkydive routes System 2 there automatically while keeping System 1 on Jev/local.
3. **Privacy Advantage Over Skydive:**
   - `SCContentFilter` strips password managers (1Password, Keychain), private windows, and user-pinned apps *before* pixels ever leave the Mac.

### 4.3 Concrete Phased Build Plan

#### Milestone 1 — Foundation: Fork Clicky + Thin Daemon + Safe Actuation
*Goal: Speak or type a command on your MacBook and watch OpenSkydive click, type, and navigate any open app safely.*

- **Fork `farzaa/clicky` (Swift/AppKit shell):**
  - Strip mandatory Cloudflare Worker proxy; replace with local macOS Keychain settings for OpenCode Go key, DeepSeek/Anthropic/Gemini API keys, and OpenAI SIWC OAuth.
  - Add a compact floating top input pill (voice + text typing toggle via `Cmd+D`, modeled on Skydive).
  - Build `HIDActuator.swift`: `CGEvent` mouse move (Deliberate/Balanced/Fast/Instant), click, double-click, right-click, drag, scroll, typing, and key combos — tagging every synthetic event via `CGEventField.eventSourceUserData`.
  - Build `HumanTakeoverMonitor.swift`: listen-only `CGEvent` tap that immediately pauses the agent (<5 ms) on any untagged physical mouse move or keypress, plus `Esc×2` panic abort.
  - Build `AXTreeCollector.swift` + `VisionOCRCollector.swift`: extract interactive `AXUIElement` nodes (setting `AXManualAccessibility = true` for Electron/Chromium apps) with exact screen-point bounding boxes, plus `VNRecognizeTextRequest` fallback.
  - Build `PrivacyBlackoutManager.swift`: dynamic `SCContentFilter(display:excludingWindows:)` excluding password managers and user-blacklisted apps.
- **Create `openskydive-daemon` (TypeScript/Node or Rust over local Unix socket/WS):**
  - Implement unified `DecisionProvider` (`jev-1.14`, `gemini-decision-1`, `gpt-6-luna-decision` via OpenCode Go or direct) and `PlannerProvider` (`DeepSeek V4.1 Flash`, `Claude Haiku/Sonnet 5.5`, `OpenAI SIWC Responses`).
  - Implement the **System 1 -> System 2 observe-act-verify loop** with **batched multi-action execution** (2–5 actions/turn) and **target-bound confirmation toasts** before risky actions (Send, Delete, Pay, Terminal).
- **Subsystems touched & key risks:** Coordinate alignment across Retina + multi-monitor setups (reuse Clicky's `NSBitmapImageRep` & `NSScreen` mapping); macOS TCC code-signing stability (use consistent local signing cert, never raw `xcodebuild` invalidation); Electron AX tree latency (cap traversal depth/node count to ~150 interactive nodes within a 30 ms budget).

#### Milestone 2 — Live Stream & Real-Time Steering ("Skydive Feel")
*Goal: Eliminate turn-based pauses; feel continuous, interruptible, and collaborative.*

- **Replace one-shot `SCScreenshotManager` with continuous `SCStream`:**
  - Maintain a 4–8 FPS local ring buffer in RAM with fast Metal/Accelerate tile-diffing; trigger System 1 verification automatically as soon as pixels settle (removing blind `sleep()` delays).
- **Wire System 1 Reflex Fan-Out on the Live Stream:**
  - Run `jev-1.14` (screen + AX) on every settle tick for parallel `ui_settled`, `step_succeeded`, `ax_choice`, `needs_confirmation`, and `box` localization.
  - Add rolling 1–2s audio stream via **local Silero VAD + streaming Parakeet/Whisper-v3-turbo** (or `gemini-decision-1` audio+screen check) to enable hands-free mode with ambient-speech rejection, mid-utterance speculative app focus, and live barge-in steering.
- **Expand `OverlayWindow.swift` into a Vector Annotation Canvas:**
  - Support circles, arrows, bounding boxes, floating text notes, and step checklists with hover-to-dismiss `X` buttons so OpenSkydive can both *teach* (point/annotate) and *execute*.
- **Add Deterministic Escape Hatches:**
  - Local AppleScript/Shortcuts runner, optional browser CDP bridge, and optional unmodified `claude -p` subprocess worker for heavy coding/terminal tasks.
- **Key risks:** State races when a user interrupts mid-action-batch (solve with monotonic `turn_id` cancellation tokens); false triggers in open-mic mode (keep push-to-talk default + opt-in hands-free gated by `addressed_to_agent >= 0.85`).

#### Milestone 3 — Fast Local MacBook Mode (Hybrid Offline -> Fully Local)
*Goal: Slash cloud spend to near-zero and enable private offline execution without sacrificing responsiveness.*

- **Local System 1 Drop-In (MLX Sidecar):**
  - Integrate **MLX 8-bit `Qwen3-VL-2B` direct logprob scorer** (~211–260 ms p50) as a local `DecisionProvider` matching Jev's typed interface (`noul` / `choice`).
  - Integrate **MLX 4-bit `Moondream 3` / `Moondream 2`** (~150–250 ms dedicated 1-token `(x, y)` grounding) for instant local canvas/pixel pointing.
  - Add local **SigLIP2** visual change gate (20–80 ms) and local **Kokoro TTS** (<100 ms TTFA).
- **Local System 2 Offline CUA (Hardware-Adaptive):**
  - **16GB MacBooks:** **MLX 4-bit `Mage-VL-Cowork` (4B)** (~2.5 GB RAM, 66% OSWorld-Verified, hybrid GUI + shell).
  - **32GB–64GB MacBook Pros:** **MLX 4-bit `Holo3-35B-A3B`** (~20 GB RAM, 3B active MoE, ~80% OSWorld-Verified, Apache-2.0).
  - Implement **automatic local-to-cloud escalation**: run local System 1/2 by default, and only burst to DeepSeek / Claude / OpenAI when local confidence drops below threshold or the agent fails verification twice in a row.
- **Macro Compilation ("Faster Than Skydive"):**
  - Log successful multi-step trajectories locally and offer one-click distillation into deterministic Tier 0 macros (AppleScript / AX sequence / Playwright), running repeated workflows in <100 ms with zero tokens.
- **Key risks:** Unified Memory pressure when running local MLX models alongside heavy Mac apps (Figma, Premiere, Docker) -> add a dynamic memory pressure monitor (`DispatchSource.makeMemoryPressureSource`) that auto-unloads local weights and seamlessly falls back to cloud APIs when RAM gets tight.
