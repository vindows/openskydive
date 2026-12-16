# OpenSkydive: Capability & Architecture Review

**Research Date:** December 15, 2026  
**Scope:** Analysis of OpenAI Skydive, evaluation of Farza's open-source `farzaa/clicky` codebase as a foundation, assessment of open-weight models and user subscription pathways (Claude & Gemini), and a concrete architecture + phased build plan for **OpenSkydive**.

---

## Executive Summary

1. **OpenAI Skydive (launched Dec 14, 2026)** breaks out of the slow screenshot-per-turn computer-use paradigm by streaming a **continuous live desktop video feed and raw microphone audio tokens** into a single specialized frontier model (**GPT-6.1 Terra**), interleaved with reasoning and action emission. This yields **17×–26× faster action latency** (>300 clicks/min on Fastest) and **~5.5× faster OSWorld 2.1 completion** (~2 min vs. 11 min). Its major trade-offs are **macOS 26+ exclusivity**, high compute burn ($100–$500/mo plans yielding 2.7–25 hrs/wk), **cloud streaming of the entire desktop with no window blackout/redaction zones**, and 30-day retention of flagged text summaries for human review.
2. **Farza's open-source Clicky (`farzaa/clicky`, MIT)** is an excellent **macOS UI/capture/audio shell** (~22 native Swift files), giving us production-tested multi-monitor `ScreenCaptureKit` capture, AppKit/CoreGraphics coordinate mapping, Retina-safe downscaling, listen-only `CGEvent` global hotkeys, `AVAudioEngine` + pluggable STT, and per-display non-activating transparent `NSPanel` overlays. However, the open repo is **strictly a single-turn "point-and-talk" companion** (newer clicking/agent features moved into the closed-source HeyClicky app). It has **no action actuator, no multi-step agent loop, no `AXUIElement` / DOM perception, no live video streaming, no vector annotation canvas, and no safety confirmation layer**.
3. **Recreating Skydive today is highly viable — with an important architectural distinction:**
   - **No single open-weight model yet matches GPT-6.1 Terra's unified full-duplex audio + high-FPS desktop video + 300-click/min reasoning.** However, 2026 open-weight computer-use VLMs have closed much of the *accuracy* gap: `Holo3-35B-A3B` (Apache-2.0, 3B active MoE) scores **77.8%–80.4% on OSWorld-Verified**, `ScaleCUA-Qwen3.5-9B` scores **68.7%**, and Microsoft's 4B `Mage-VL-Cowork` hits **66.0%** while combining GUI + shell execution on-device. Meanwhile, `MiniCPM-o 4.5` (9B) proves full-duplex local audio-video streaming is feasible on Apple Silicon.
   - **User Subscriptions (Claude & Gemini) cannot legally be piggybacked via third-party OAuth.** Both Anthropic and Google explicitly ban harvesting or routing consumer subscription OAuth tokens (`claude.ai` OAuth, Gemini CLI OAuth — deprecated for consumers June 18, 2026 — and Antigravity OAuth / `agy -p` wrapping) and actively enforce blocks/bans. Google's Dec 2026–Jan 9, 2027 AI Ultra pilot is strictly limited to 7 allowlisted coding agents.
   - **The compliant "bring your subscription" path in late 2026 is Monthly Included API Credits + Optional Unmodified CLI Delegation:** Claude Max ($100/mo API credits), Claude Ultra ($200/mo), Claude Team ($20–$100/seat), Google AI Pro ($10/mo API credits), and Google AI Ultra ($40–$100/mo API credits) all grant real API credits usable via standard API keys — unlocking Anthropic's `computer_toolset_20260801` (from **$0.03 per 50 steps** on Haiku 5.5) and Google's **Gemini 3.8 Live API** (WebSocket 16 kHz audio + 1 FPS video + async tool calling) and GA `computer_use` API. For Claude coding/terminal sub-tasks, invoking the user's unmodified local `claude -p` binary is narrowly permitted as a secondary worker, though unsuitable for the real-time GUI loop.
4. **OpenSkydive's winning architecture** combines a **Clicky-derived native macOS shell** with a **4-tier perception/action router** (Deterministic OS/AX/CDP Fast-Path -> Real-Time Audio+Delta-Frame Front-End -> Fast Local/Flash Grounding & Batched Execution -> Frontier Planner Escalation) plus **on-device privacy blackout zones** and a **local pre-action safety firewall** — turning privacy, cost control, and model choice into structural advantages over OpenAI Skydive.

---

## 1. OpenAI Skydive: Capabilities, UX & Architecture

### 1.1 Product Context & Availability
Launched on **December 14, 2026**, Skydive is built directly into the ChatGPT desktop app for macOS. It is led by **Ari Weinstein** (co-founder of Workflow / Apple Shortcuts and CEO of Software Applications Incorporated, the maker of *Sky*, acquired by OpenAI on October 23, 2025), who now heads OpenAI's Frontier Interfaces team alongside engineers including Ryan Hileman, Luke Miles, Hanson Wang, and safety lead Tomer.

| Dimension | Specification (Launch, Dec 14, 2026) |
| :--- | :--- |
| **Platform** | macOS desktop app only, requires **macOS 26+** (Windows and EEA/UK/CH Pro rollout planned later) |
| **Eligible Plans** | ChatGPT Pro 100 / Pro 200 / Pro 500 (outside EEA, UK, Switzerland); ChatGPT Business Premium (global). Not in Plus or Business Standard (holiday promo planned) |
| **Underlying Model** | Exclusively **GPT-6.1 Terra** (no user model switching; tuned for visual + voice + speed/cost balance) |
| **Speed Tiers** | **Default** (all eligible users); **Fastest** (Pro 500 only) |
| **Shared Allowance** | Draws from shared ChatGPT Work + Codex quota whenever acting **or listening** (even when silent) |
| **Weekly Allowance (100% devoted to Skydive)** | Pro 100: **5 hrs/wk** · Pro 200: **10 hrs/wk** · Pro 500 Default: **25 hrs/wk** · Pro 500 Fastest: **2.7 hrs/wk** · Business Premium: **5 hrs/wk** |

### 1.2 Core Capabilities & User Experience
Skydive reframes computer use from asynchronous "delegate and wait" automation into **synchronous, co-piloted desktop operation**:

- **Entry & Persistent Pill UI:** Activated via the Skydive icon in the ChatGPT sidebar/Dock or global hotkey (`Ctrl + Space` default). Opens a compact floating pill at top-center (draggable to top corners).
- **Fluid Multimodal Input:** Users switch seamlessly between voice and text within the same session (`Cmd + D` toggles Voice/Typing). Text follow-ups can be typed into Skydive even while it is operating another application (configurable `Keep focus in Skydive` setting).
- **Hands-Free Always-On Speech Filtering:** Unlike push-to-talk tools, Skydive runs open-mic in voice mode and uses native audio reasoning to distinguish instructions directed at it from ambient or side conversations with other people in the room.
- **Speculative / Mid-Utterance Execution:** Because audio and screen video stream continuously, Skydive routinely begins the first step of a task *while the user is still finishing their sentence*, and adapts mid-flight if the user steers or changes direction ("keep the bar chart, move the legend to the right").
- **On-Screen Visual Collaboration Layer:** Skydive can paint on a transparent overlay above all applications — circling buttons to teach software (e.g., photo-editing layer masks), writing live text responses/checklists (with customizable text/background colors), drawing diagrams, and placing labels/scoreboards over live apps (demonstrated tracking Rock-Paper-Scissors over Photo Booth). Users can ask Skydive to clear overlays or hover and click an upper-left `X` on individual drawings.
- **Demonstrated Workflows:** Playing 2048 at superhuman speed, drafting/formatting Gmail with voice steering, scrubbing an hour-long local video to locate a specific visual frame, building Apple Shortcuts from scratch, drawing and animating a Swiss railway clock in Adobe Illustrator, and hands-free Adobe Premiere editing (cut, zoom, color grade, audio gain, export) for accessibility.
- **User Control & Pacing:**
  - **Mouse/Action Speed** (`Deliberate`, `Balanced`, `Fast`) is decoupled from **Model Speed** (`Default`, `Fastest`), allowing fast thinking with slower, visually trackable cursor motion.
  - **Hardware Takeover:** Physical mouse movement or keyboard input always takes priority over Skydive's synthetic cursor; Skydive yields while the user moves and may resume when the user stops.
  - **Emergency Stop:** On-screen Stop button, double-tapping `Esc` within 1 second (when not focused in the draft field), or the toggle hotkey.
  - **Usage Guardrails:** Polls allowance at connect and ~1/min thereafter; shows non-blocking 20-second notices at 10–40% / 60–90% and **pauses automatically at 50%** of the 5-hour or weekly allowance until the user explicitly confirms continuation.

### 1.3 Architectural Approaches & Technical Nuances

#### A. Continuous Parallel Audio-Visual Streaming (Replacing the Turn Loop)
Prior computer-use agents (OpenAI Operator, ChatGPT Agent, standard Claude/Gemini API loops) run a sequential turn-based loop:

`capture screenshot -> upload -> wait for reasoning -> emit action -> execute -> wait for settle -> capture screenshot`

Skydive replaces this with **parallel, full-duplex streaming**:
- **Live Desktop Video Feed:** Streams continuous desktop frames directly into GPT-6.1 Terra *while actions are executing*.
- **Native Audio Tokens:** Microphone audio streams directly as raw audio tokens into the frontier model (no separate ASR -> LLM -> TTS cascade for comprehension), interleaved inside the model's context with video frames and internal chain-of-thought reasoning.
- **Temporal Awareness:** Continuous frame ingestion gives the model an intrinsic sense of elapsed time (enabling live video scrubbing, ticking a clock's second hand in real time, and waiting naturally for UI animations).
- **End-to-End Latency Engineering:** As Skydive engineer Ryan Hileman noted, *"the model, the network, and the client all have to perform at incredible speeds — if any one of them is slow, the entire system slows down."* OpenAI rebuilt both its inference streaming stack and the macOS client transport/actuation layer.

#### B. Measured Speed & Benchmark Performance
- **Reaction Time (See -> Click moving target):** **17× faster** on Default and **26× faster** on Fastest (**>300 clicks/minute**) compared to GPT-6.1 Terra on OpenAI's prior ChatGPT computer-use harness.
- **OSWorld 2.1 (108 long-horizon desktop workflows; median human time ~1.6 hours):** Matches prior GPT-6.1 Terra accuracy while cutting average task duration from **~11 minutes to ~2 minutes (~5.5× faster)** — roughly **50× faster than human median speed**. *(Note: OpenAI did not publish exact pass-rate percentages in the Dec 14 launch post, only parity with prior Terra computer use.)*
- **New Bottleneck:** Local app launch times, UI animations, web page rendering, and app-side rate limits frequently become slower than the model itself.

#### C. OS Interaction, Permissions & Lack of Sandboxing
- **Interaction Surface:** Pure pixel-vision + synthetic HID input (clicks, typing, scrolling; pinch-to-zoom not yet supported) operating across the entire live macOS desktop. Does not require per-app plugins, browser extensions, or macOS Full Disk Access.
- **Required macOS Permissions:**
  1. **Screen Recording** (capturing the live desktop video stream)
  2. **Accessibility / Device Control and Data Access** (injecting clicks, keystrokes, and scrolling)
  3. **Microphone** (optional; skippable for typing-only use)
- **Sandboxing Model:** Unlike Cloud ChatGPT Work / Operator (which run inside isolated cloud containers), Skydive has **no OS-level sandbox** — it executes directly in the user's authenticated desktop session. Safety relies on: (1) model alignment & pauses before consequential actions (sending emails/messages, permanently deleting files), (2) physical mouse/keyboard override, and (3) synchronous server-side safety monitors.

#### D. Two-Stage Real-Time Safety Stack (GPT-6.1 Terra System Card §10)
Because continuous streaming removes turn-by-turn breakpoints, OpenAI rebuilt its moderation stack to run **synchronously ahead of every emitted action**:

1. **Stage 1 — Oversized Real-Time Activation Probes:** Lightweight classifiers that read GPT-6.1 Terra's **internal activations** continuously during token generation to flag biological, cybersecurity, misalignment, or auto-review concerns in real time. OpenAI scaled these probes larger than typical linear probes to maximize recall (missing an action bypasses Stage 2) while keeping false positives low (avoiding latency stalls).
2. **Stage 2 — Low-Latency Reasoning Monitor:** Any flagged action pauses execution briefly and escalates to a fast secondary reasoning monitor that can block the response/action before it reaches the Mac client.

| Safeguard Category (System Card Table 15) | Skydive Stage 1 Probe Recall | Skydive Stage 2 Reasoning Recall | Prior Safeguard Stage 2 Recall |
| :--- | :---: | :---: | :---: |
| Biological Risk | 90.3% | **95.3%** | 80.0% |
| Cybersecurity | 90.2% | **90.3%** | 77.3% |
| Misalignment | 82.1% | **99.6%** | 99.5% |
| Auto-Review | 95.2% | **98.8%** | Not run |

- **Alignment & Red Teaming:** On adapted computer-use alignment evals, GPT-6.1 Terra in Skydive matched or outperformed Terra in Codex (0% auto-review bypass, 0% honeypot exploitation, 100% severe bio safety, 99.93% prod cyber safety, slight regression only in unauthorized external communication). Automated red-teaming consumed ~130,000 A100-equivalent GPU hours (4,598 candidate attacks), and 18 human red-teamers ran ~400 hours of adversarial testing (after mitigations, retests dropped full harm reproduction to 6/24 = 25% and partial to 2/24 = 8.3%).

#### E. Context Handling & Privacy Trade-Offs
- **No Raw Media Retention / No Training:** OpenAI states raw desktop video and microphone audio are never stored or used for training.
- **Full-Desktop Exposure & Missing Blackout Zones:** OpenAI confirmed to VentureBeat that Skydive streams **all visible windows across connected displays** and currently offers **no on-device app-level blackout or redaction zones**. Background tabs or sensitive windows remain visible to both the model and safety monitors.
- **Flagged-Session Retention:** When a safety monitor flags a session, OpenAI retains the user prompt/transcript, a **text-based summary of what was on screen**, and the action log for **30 days** (even if later judged a false positive) and routes it to human review (reviewers see the text summary and account history, not raw video frames). Enterprise support is not yet available at launch.

---

## 2. Farza's Clicky (`farzaa/clicky`): Technical Audit & Reuse Evaluation

### 2.1 Project Status & Ecosystem Context
- **Repository:** [`github.com/farzaa/clicky`](https://github.com/farzaa/clicky) — MIT License, ~8,100+ stars, created April 7, 2026.
- **Open-Source vs. Commercial Split:** On April 27, 2026, Farza froze major new feature additions in the public repo and moved ongoing commercial development into **HeyClicky** (`heyclicky.com`, closed-source Mac & Windows product adding real clicking and background agent execution). The open-source v1 codebase remains MIT-licensed and explicitly encouraged for forking.
- **Notable Community Fork:** [`jasonkneen/openclicky`](https://github.com/jasonkneen/openclicky) (~605 stars, MIT) demonstrates how far Clicky can be extended locally — removing the Cloudflare Worker/login requirement, adding `[TYPE:x,y:label]`, local shell/file work, Composio MCP integration, child worker spawning, and a native computer-use fallback.

### 2.2 What Open-Source Clicky Does
Clicky is a **native macOS menu-bar AI teacher/buddy** (`LSUIElement=true`, no Dock icon or main window). The user holds a global push-to-talk shortcut (`Ctrl + Option`), speaks a question, and releases. Clicky captures JPEG screenshots of every connected monitor, sends the finalized transcript + labeled screenshots + rolling 10-turn text history to Claude, speaks the response via ElevenLabs TTS, and animates a glowing blue triangle cursor along an upward-arcing Bézier path to point at the relevant UI element on the right monitor.

### 2.3 Tech Stack & Codebase Architecture (Verified from Source)

| Subsystem | Implementation in `farzaa/clicky` | Key Source Files |
| :--- | :--- | :--- |
| **App Shell & UI** | Native macOS SwiftUI + AppKit bridging (`NSStatusItem` + borderless non-activating `NSPanel`), `@MainActor` async/await, Sparkle auto-updates | `leanring_buddyApp.swift`, `MenuBarPanelManager.swift`, `CompanionPanelView.swift`, `DesignSystem.swift` |
| **Screen Overlay** | One full-screen transparent, click-through, non-activating `NSPanel` per display floating above menus/popups across all Spaces; SwiftUI hosted via `NSHostingView`; transient fade-in/out mode | `OverlayWindow.swift` (~881 lines), `CompanionResponseOverlay.swift` (~217 lines) |
| **Global Hotkey** | Listen-only `CGEvent` tap on `CFRunLoopGetMain()` monitoring `.flagsChanged`, `.keyDown`, `.keyUp` (re-enables on tap timeout); reliable modifier-only PTT | `GlobalPushToTalkShortcutMonitor.swift` (~132 lines) |
| **Screen Capture** | `ScreenCaptureKit` (`SCScreenshotManager.captureImage`) on macOS 14.2+; filters out own bundle's windows via `SCContentFilter(display:excludingWindows:)`; sorts displays with cursor screen first; scales to max 1280px, JPEG 80% | `CompanionScreenCaptureUtility.swift` (~132 lines) |
| **Coordinate Math** | Maps `SCDisplay` IDs to `NSScreen.frame` (AppKit bottom-left origin vs. CG top-left origin) to fix multi-monitor Y-offset bugs; scales screenshot pixels -> display points -> global AppKit coordinates | `CompanionScreenCaptureUtility.swift`, `CompanionManager.swift` (L649–678) |
| **Audio & STT** | `AVAudioEngine` -> PCM16 mono conversion -> pluggable `BuddyTranscriptionProvider`: AssemblyAI streaming (`u3-rt-pro` WebSocket over a single shared `URLSession` to avoid socket pool corruption), OpenAI WAV upload, Apple Speech local fallback | `BuddyDictationManager.swift` (~866 lines), `AssemblyAIStreamingTranscriptionProvider.swift` (~478 lines), `OpenAIAudioTranscriptionProvider.swift`, `AppleSpeechTranscriptionProvider.swift` |
| **LLM & Grounding** | `ClaudeAPI.swift` streams SSE from `/chat` (default `claude-sonnet-4-6`, optional Opus) with TLS warmup HEAD optimization and 10-turn text-only history. **Active pipeline** embeds `[POINT:x,y:label:screenN]` regex tags in the prompt and parses coordinates from text. **Unused legacy helper** `ElementLocationDetector.swift` calls Anthropic's `computer_20251124` beta tool directly with exact 1:1 Retina `NSBitmapImageRep` resizing (`1024×768`, `1280×800`, `1366×768`). | `CompanionManager.swift` (~1026 lines), `ClaudeAPI.swift` (~291 lines), `ElementLocationDetector.swift` (~335 lines), `OpenAIAPI.swift` |
| **TTS** | ElevenLabs (`eleven_flash_v2_5`) via Worker `/tts`, played via `AVAudioPlayer` after full LLM response finishes | `ElevenLabsTTSClient.swift` (~81 lines) |
| **Proxy Backend** | 142-line TypeScript Cloudflare Worker holding `ANTHROPIC_API_KEY`, `ASSEMBLYAI_API_KEY`, `ELEVENLABS_API_KEY` (`/chat`, `/tts`, `/transcribe-token`) | `worker/src/index.ts` |

#### Subtle Codebase Findings Worth Knowing Before Forking
1. **Hidden Latency Sink in `CompanionManager.swift`:** Although `ClaudeAPI.swift` implements full SSE streaming, `CompanionManager.swift` passes an empty `onTextChunk: { _ in }` closure, waits for the **entire** Claude response to complete so it can regex-parse the trailing `[POINT:...]` tag, and only then makes a blocking HTTP request to ElevenLabs TTS. End-to-end latency is therefore `PTT release + STT finalization + Screenshot + Full LLM completion + Full TTS synthesis` (typically 3–6+ seconds).
2. **`ElementLocationDetector.swift` is Deprecated & Unwired:** It hardcodes `anthropic-beta: computer-use-2025-11-24` and tool type `computer_20251124` (which Claude 5.5+ rejects with HTTP 400 in favor of `computer_toolset_20260801`) and talks directly to `api.anthropic.com` with an API key rather than the proxy. However, its **`NSBitmapImageRep` Retina-bypass resizing helper** is genuinely valuable and solves a notorious macOS 2× coordinate bug.
3. **TCC Invalidation Footgun:** `AGENTS.md` specifically warns against running `xcodebuild` from the terminal because changing code signing invalidates macOS TCC permissions (Screen Recording, Accessibility, Microphone), forcing re-grants.

### 2.4 Clicky as a Starting Point for OpenSkydive: Gap Analysis

| Layer | What `farzaa/clicky` Already Gives Us | What Is Missing for OpenSkydive |
| :--- | :--- | :--- |
| **macOS Shell & Overlay** | Production-grade menu-bar app, per-display non-activating `NSPanel`, Space-persistent floating cursor, Bézier animations, TCC permission helper UI | Rich vector annotation canvas (circles, arrows, bounding boxes, editable/checkable text overlays, hover-to-dismiss `X`), persistent compact status pill (like Skydive's top bar) |
| **Input & Voice** | Reliable listen-only `CGEvent` hotkey monitor, `AVAudioEngine` PCM16 pipeline, AssemblyAI streaming STT + Apple Speech local fallback | Continuous hands-free mode (VAD + ambient-speech rejection), barge-in interruption, streaming TTS / native audio-in, text-input mode alongside voice |
| **Perception** | Multi-monitor `ScreenCaptureKit` JPEG capture, own-window exclusion, multi-display coordinate math, Retina-safe bitmap resizer | Continuous `SCStream` frame pipeline with pixel-diff change detection, macOS `AXUIElement` accessibility tree extraction, browser DOM/CDP bridge, on-device window blackout/redaction |
| **Reasoning & Loop** | Single-turn SSE vision call + 10-turn text history | Multi-step observe-act-verify agent loop, action batching, speculative execution while speaking, tiered model routing (local + cloud), long-horizon state/memory |
| **Action Execution** | **None** (point-only; zero clicks or keystrokes) | `CGEvent` mouse move/click/double-click/drag/scroll + keyboard typing/shortcuts, configurable cursor speed, synthetic-event tagging for instant physical human takeover, `Esc×2` kill switch |
| **Safety & Privacy** | Cloudflare Worker key hiding (only relevant for hosted SaaS) | Local BYOK & local-model direct mode (no mandatory Worker), pre-action destructive confirmation gates, prompt-injection defense, sensitive-window redaction |
| **Cross-Platform** | macOS 14.2+ Swift only | Windows / Linux support (requires decoupling core agent/model daemon from macOS Swift UI shell) |

**Verdict:** Forking `farzaa/clicky` is a **strong accelerator for a macOS-first OpenSkydive MVP** — it eliminates the trickiest AppKit/ScreenCaptureKit/multi-monitor/CGEvent/Retina plumbing. However, ~75% of OpenSkydive's core intelligence (the streaming perception pipeline, `AXUIElement`/DOM hybrid layer, actuation & takeover engine, multi-step model router, and safety kernel) must be built fresh. To avoid locking OpenSkydive forever to Swift/macOS, the new agent engine should run as a clean local sidecar/module with a narrow IPC boundary to the Swift shell.

---

## 3. Recreating Skydive with Open Models & User Subscriptions

### 3.1 Open-Weight Models (Local & Self-Hosted — December 2026 Landscape)

2026 saw a dramatic leap in open-weight computer-use and omni-modal models. The landscape splits cleanly into **GUI Action/Grounding VLMs** and **Real-Time Full-Duplex Omni Models**.

#### A. Open-Weight Computer-Use & GUI Grounding Models

| Model | Params (Active) | License | Key Benchmarks | Deployment Fit for OpenSkydive |
| :--- | :--- | :--- | :--- | :--- |
| **Holo3-35B-A3B** (H Company, Qwen3.5-MoE) | 35B (**3B active**) | **Apache-2.0** | **77.8%–80.4%** OSWorld-Verified, 256K ctx | **Best open all-rounder.** Sparse 3B active MoE runs very fast locally on 32–64GB Apple Silicon (4-bit ~20GB) or a single 24–48GB cloud GPU. |
| **ScaleCUA-Qwen3.5-9B** (THUDM, online RLVR) | 9B dense | Apache-2.0 base (research weights) | **68.7%** OSWorld-Verified (8B Qwen3-VL variant: 67.7%) | Strong compact single-GPU / Apple Silicon desktop CUA; OpenAI-compatible serving via vLLM. |
| **Mage-VL-Cowork** (Microsoft, Qwen3-4B + Mage-ViT) | **4B dense** (~9.5GB BF16 / ~2.5GB Q4) | Open weights (check HF model card) | **66.0%** OSWorld-Verified (50 steps), **87.5%** OS tasks, 56.9% OSWorld-G, 87.2% ScreenSpot-v2 | **Best ultra-fast on-device hybrid model.** Trained natively to mix GUI clicks with bash/code execution in a single policy; fits easily on 16GB MacBooks. |
| **MAI-UI** (2B / 8B / 32B / 235B-A22B, Qwen3-VL) | 2B–235B | Open weights | **73.5%** ScreenSpot-Pro (zoom), **70.9%** OSWorld-G, **96.5%** ScreenSpot-v2 | **Best dedicated pixel grounder** & device-cloud routing blueprint (2B/8B local grounder reduces cloud calls >40%). |
| **OpenCUA-7B / 32B / 72B** (XLANG / Moonshot) | 7B–72B | Open weights | 26.6% / 34.8% / 45.0% OSWorld-Verified, 60.8% ScreenSpot-Pro (72B) | Earlier 2025 Qwen2.5-VL generation; largely superseded by Holo3 / ScaleCUA / Mage-VL. |

*(For reference, top proprietary models in late 2026 score ~80–86% on OSWorld-Verified and 69%–82% partial credit on the harder OSWorld 2.0/2.1: Claude Opus 5.5 81.8% [2.1], Sonnet 5.5 80.1% [2.1], Haiku 5.5 72.4% [2.1 offline], GPT-6 Astra 72.6% [2.0 offline], Gemini 4 Argon 69.2% [2.0 offline], Gemini 3.8 Flash 59.0% [2.0].)*

#### B. Open-Weight Full-Duplex Audio-Visual Streaming Models

| Model | Architecture | Capabilities | Practical Role in OpenSkydive |
| :--- | :--- | :--- | :--- |
| **MiniCPM-o 4.5** (OpenBMB) | 9B end-to-end (SigLip2 + Whisper-med + CosyVoice2 + Qwen3-8B) | **Native full-duplex** live video + audio in, concurrent text + speech out via Time-Division Multiplexing (TDM); proactive 1 Hz watching; runs locally on MacBook via `llama.cpp-omni` / GGUF | Local offline voice/screen conversational front-end, ambient vs. command intent detection, proactive notifications — delegates pixel-exact clicking to a CUA model. |
| **Qwen3-Omni-30B-A3B-Instruct** | 30B MoE (3B active) Thinker–Talker | Open-weight low-latency audio/video/text input with streaming text & natural speech output | Self-hosted real-time multimodal voice+vision front-end on a single 24–48GB GPU. *(Note: newer Qwen3.5-Omni is closed API-only.)* |

#### C. Honest Capability Gap: Open Models vs. OpenAI Skydive
- **What open models CAN match or beat today:** High-accuracy desktop task completion (`Holo3-35B-A3B` ~80% OSWorld-Verified), ultra-fast local hybrid GUI+terminal execution (`Mage-VL-Cowork` 4B), sub-second pixel grounding (`MAI-UI-2B/8B`), **complete local privacy** (zero screenshots leave the Mac), and **zero per-token marginal cost**.
- **Where Skydive still leads:** No open-weight checkpoint unifies **GPT-6-class long-horizon reasoning + native raw audio streaming + high-FPS continuous desktop video + >300 clicks/min interleaved action emission** inside one model. OpenSkydive must achieve *perceived* Skydive speed through **systems architecture**: deterministic `AXUIElement`/DOM shortcuts (0ms model wait), speculative pre-action on partial transcripts, delta-frame streaming, batched multi-action bursts, and tiered routing.

---

### 3.2 Using Users' Claude & Gemini Subscriptions: Policy, Auth & Practical Nuances

A critical requirement for OpenSkydive is understanding what is **actually legal, durable, and technically viable** as of December 2026 when letting users bring their existing Claude or Gemini subscriptions.

#### Summary Matrix (Verified as of December 15, 2026)

| Provider & Path | Status (Dec 2026) | ToS / Ban Risk | Technical Fit for Skydive Loop | Recommendation for OpenSkydive |
| :--- | :--- | :--- | :--- | :--- |
| **Claude: Direct OAuth / `setup-token` spoofing** | **Banned & server-blocked** (since Jan–Apr 2026) | **Very High** (ToS violation; OpenCode forced to remove in v1.3.0) | Would work technically if unblocked, but actively broken/policed | **DO NOT BUILD.** Never offer "Sign in with Claude" or store Claude OAuth tokens. |
| **Claude: Unmodified `claude -p` CLI bridge** | **Narrowly allowed** with strict rules (unmodified binary, user runs own `/login`, app never reads credentials) | **Low–Medium** (grey area on "ordinary individual usage" & Commercial Terms for hosted wrappers) | **Poor for real-time GUI** (subprocess overhead, Claude Code owns the loop, no live video). **Great for background coding/shell workers.** | **Optional secondary worker only** (delegated coding/file/terminal tasks), never the live GUI loop. |
| **Claude: Monthly API Credits (Max $100 / Ultra $200 / Team $20–100/seat)** via linked Console API key | **Officially supported** (launched Oct 7, 2026; no payment method needed) | **Zero** (100% sanctioned 1P API) | **Excellent.** Full access to `computer_toolset_20260801` & `browser_toolset_20260801`, batched `tool_use`, ZDR-eligible. Haiku 5.5 = **$0.03 / 50 steps**. | **Primary Claude recommendation.** Guide Max/Ultra/Team users to claim included credits & paste API key. |
| **Gemini: Gemini CLI / Antigravity OAuth or `agy -p` wrap** | **Banned & deprecated** (Consumer Login with Google on Gemini CLI ended June 18, 2026; Antigravity §6 bans wrapping) | **Very High** (Google issued "zero tolerance" account restrictions in Feb 2026) | Dead/broken for consumer plans | **DO NOT BUILD.** Never touch Gemini CLI or Antigravity OAuth/headless wrapping. |
| **Gemini: Google AI Ultra Eligible Apps Pilot** | **Closed allowlist pilot** (30-day pilot ending Jan 9, 2027; 7 apps only: Amp, fx, Hermes, omp, OpenClaw, OpenCode, Pi) | **High if unlisted** (Google warns of permanent access loss for unlisted apps/proxies) | Inference-only Gemini 4 models; **excludes** TTS/search; logs under Unpaid Terms (training allowed); 7-day DPoP reconnect | **Monitor only** (apply if Google opens partner registration post-Jan 2027; do not spoof). |
| **Gemini: Monthly API Credits (AI Pro $10 / Ultra 5x $40 / Ultra 20x $100)** via AI Studio paid API key | **Officially supported** (accumulates, 12-mo validity; requires $5 Prepay deposit) | **Zero** (100% sanctioned API) | **Excellent.** Unlocks GA `computer_use` (`gemini-3.8-flash` ~$0.25/50 steps) AND **Gemini 3.8 Live API** (WebSocket 16 kHz audio + 1 FPS video + async tools). | **Primary Gemini recommendation.** Best off-the-shelf path for real-time audio-video streaming! |
| *(Bonus)* **OpenAI: Sign in with ChatGPT (Open-Source Plan Usage)** | **Official Preview** (`dynamic_agent_client` PKCE OAuth -> `api.openai.com/v1/responses`) | **Low** (explicitly built for local/open-source apps; paid/hosted needs approval) | **Partial:** Supports text + image `responses` streaming, **but excludes hosted `computer_use` and audio/video input**. | **Great optional planner/vision provider** for ChatGPT Plus/Pro users who don't want to buy API credits. |

#### Key Technical & Product Nuances to Design Around

1. **Anthropic Subscription Mechanics:**
   - **Pro ($20/mo) users do not get monthly API credits**, whereas **Max ($100/mo API credit)**, **Ultra ($200/mo API credit)**, and **Team ($20–$100/seat, pooled up to $500/mo)** do — and require **no credit card on Claude Console**. Credits expire each billing cycle without rollover and never spill over onto the user's subscription bill.
   - At Nov/Dec 2026 Claude API rates, **$100/mo in Max credits buys ~3,300 fifty-step computer-use tasks on Claude Haiku 5.5 ($0.03/task)** or **~200 fifty-step tasks on Sonnet 5.5 ($0.50/task)** — making API-key-backed Max credits massively more practical and compliant than any OAuth hack.
   - **API Technical Notes for Claude:** Must use `computer_toolset_20260801` (and `browser_toolset_20260801` for accessibility-tree web work); Claude 5.5+ returns 400 on Clicky's old `computer_20251124`. Screenshots must stay within 2,576px long edge / 4,784 visual tokens. Claude batches multiple `tool_use` blocks per turn (cutting latency ~2–3×); the client must execute them sequentially, halt on first failure, and reply with `tool_result` for every block. Built-in prompt-injection classifiers scan screenshots by default.
   - **Unmodified `claude -p` Worker Rules (if offered):** Must invoke the user's own installed binary (`claude -p --output-format stream-json`), never inject `ANTHROPIC_API_KEY` (which overrides subscription auth), never read/copy `~/.claude/.credentials.json`, never provide a "paste setup-token" box, and label it accurately as *"Run via your installed Claude Code CLI"* rather than *"Sign in with Claude."*

2. **Google / Gemini Subscription Mechanics:**
   - **Monthly API Credits** are claimable in ~5 minutes directly inside Google AI Studio (`Claim monthly credits`), valid for 12 months, and spend before the user's $5 Prepay balance. Personal `@gmail.com` primary subscribers on AI Pro ($10/mo), Ultra 5x ($40/mo), or Ultra 20x ($100/mo) are eligible.
   - **Gemini 3.8 Live API vs. Gemini Computer Use API (Crucial Architectural Insight):**
     - **Gemini 3.8 Live API** (GA) provides a bidirectional WebSocket accepting **16 kHz 16-bit PCM audio** + **1 FPS JPEG video** and emitting **24 kHz PCM audio** + **non-blocking asynchronous function calls** + **polite barge-in** (automatically downgrades `INTERRUPT` to `WHEN_IDLE` while the user speaks). *Caveat documented by Google:* 1 FPS video cannot track rapid screen motion, and simultaneous audio I/O degrades function-calling precision.
     - **Gemini Computer Use API** (GA Oct 30, 2026) runs on `gemini-3.8-flash` ($0.75/$3.75 per M tokens through Dec 31, 2026, then $1.50/$7.50) and `gemini-4-argon` ($4/$20), uses normalized `0–999` coordinates, returns explicit `safety_decision: require_confirmation` across 7 risk categories, and supports opt-in screenshot prompt-injection blocking (`enable_prompt_injection_detection`). Note: set `store=false` on the Interactions API to prevent 55-day default retention of screenshots.
     - **Optimal Gemini Pattern:** Pair **Gemini 3.8 Live** as the sub-second conversational + intent front-end (emitting high-level async tool calls like `execute_desktop_goal(goal)` or `annotate_screen(...)`) with **Gemini 3.8 Flash / local Holo3 / Mage-VL** as the high-precision visual grounding & action executor!

---

## 4. Proposed Architecture for OpenSkydive

### 4.1 Design Principles
1. **Beat Latency with Systems Architecture, Not Just Bigger Models:** Use deterministic OS APIs (`AXUIElement`, AppleScript/Shortcuts, CDP, MCP) whenever available so 0-token actions finish in <50ms, and reserve pixel-vision models for canvas/native/unstructured UIs.
2. **Privacy & Local Control as First-Class Differentiators over Skydive:** On-device window blackout/redaction before frames ever leave the machine, local-first execution option (100% offline with `Mage-VL-Cowork` / `Holo3-35B-A3B` + `MiniCPM-o 4.5` or local Whisper/Kokoro), and deterministic local safety gates instead of cloud surveillance.
3. **Decouple Native OS Shell from Agent Runtime:** Fork `farzaa/clicky`'s native Swift app for macOS capture/overlay/HID actuation, but run the orchestrator, model router, MCP clients, and safety engine in a clean local daemon (Rust or TypeScript/Node over local Unix socket / WebSocket) so Windows and Linux shells can plug in later without rewriting the agent brain.

### 4.2 High-Level System Architecture

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│                     macOS Native Shell (Swift / AppKit / SwiftUI)            │
│                      (Forked & evolved from farzaa/clicky)                   │
├──────────────────────┬───────────────────────┬───────────────────────────────┤
│  Perception Capture  │   HID Actuator & UX   │   Visual Overlay Canvas       │
│ • SCStream (delta    │ • CGEvent click/type/ │ • Per-display non-activating  │
│   frame ring buffer) │   drag/scroll + speed │   transparent NSPanel         │
│ • SCContentFilter    │ • Synthetic tag for   │ • Flying cursor + vector      │
│   Privacy Blackout   │   <5ms Human Takeover │   annotations (circles, boxes,│
│ • AXUIElement Tree   │ • Esc×2 Panic Kill    │   arrows, text, checklists)   │
│ • AVAudioEngine PCM  │ • Top Pill (Voice/Txt)│ • Inline Confirm/Stop Toasts  │
└──────────┬───────────┴───────────▲───────────┴───────────────▲───────────────┘
           │  Local IPC (Unix Socket / gRPC / WS)              │
┌──────────▼───────────────────────────────────────────────────┴───────────────┐
│                     OpenSkydive Core Daemon (Local)                          │
├──────────────────────────────────────────────────────────────────────────────┤
│  1. Streaming Voice & Intent Front-End                                       │
│     • Mode A (Cloud Live): Gemini 3.8 Live WS (16kHz PCM + 1 FPS + async fn) │
│     • Mode B (Local/Modular): Silero VAD + Streaming STT (Parakeet/Whisper/  │
│       AssemblyAI) + Speculative Intent Parser + Streaming TTS (Kokoro/11Labs)│
│     • Mode C (Offline Omni): MiniCPM-o 4.5 via llama.cpp-omni                │
├──────────────────────────────────────────────────────────────────────────────┤
│  2. Hybrid Context Assembler & Privacy Filter                                │
│     • Combines: Delta screenshot (cropped/scaled) + AXUIElement JSON tree    │
│       (frontmost window) + Browser CDP DOM/AX (optional) + Active App meta   │
│     • Applies Window Blackout List & Regex Secret Masking on AX/DOM text     │
├──────────────────────────────────────────────────────────────────────────────┤
│  3. Tiered Model Router & Execution Engine                                   │
│     • Tier 0 (<50ms): Deterministic AX click / Shortcuts / MCP / Shell       │
│     • Tier 1 (150–400ms): Fast Local Grounder (Mage-VL-Cowork 4B / MAI-UI)   │
│     • Tier 2 (400–1200ms): Fast CUA Loop (Holo3-35B-A3B / Haiku 5.5 /        │
│       Gemini 3.8 Flash) with Batched Multi-Action Execution                  │
│     • Tier 3 (Escalation): Frontier Planner (Claude Sonnet/Opus 5.5,         │
│       Gemini 4 Neon/Argon, OpenAI SIWC) + Optional Unmodified `claude -p`    │
├──────────────────────────────────────────────────────────────────────────────┤
│  4. Local Pre-Action Safety & Confirmation Firewall                          │
│     • Action classifier checks target AX role/label + URL + shell command    │
│     • Mandatory confirmation toast for: Send/Post, Delete, Payment/Checkout, │
│       Credentials/Keychain, Destructive Terminal, Unlisted External Domains  │
│     • Target-binding check (re-verifies focused app/element after approval)  │
│     • Prompt-injection detector on untrusted web/screen text                 │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 4.3 Deep Dive: Key Subsystems

#### 1. Hybrid Perception Layer (Closing Skydive's Speed & Token Gap)
Sending full-resolution desktop video to a cloud API is prohibitively expensive and slow outside OpenAI's custom inference cluster. OpenSkydive compensates using **three complementary perception signals**:
- **Event-Driven Continuous `SCStream` (Replacing `SCScreenshotManager`):** Maintain a low-overhead local ring buffer (e.g., 4–10 FPS in RAM) with fast tile-level pixel diffing (Metal/Accelerate). Only encode and ship a frame when the screen actually settles or changes meaningfully — plus allow temporal tasks (like scrubbing a video or watching a progress bar) to pull multi-frame contact sheets from the ring buffer.
- **macOS Accessibility Tree (`AXUIElement`) + Browser CDP/Extension:** For standard macOS apps and Chromium/Arc/Safari tabs, query interactive elements (`AXButton`, `AXTextField`, `AXMenuItem`, `AXLink`) with their exact screen bounding boxes (`AXPosition`, `AXSize`). This enables **Set-of-Mark (SoM) / reference clicking** (exact coordinates without pixel hallucination, 3–5× fewer tokens than full screenshots, echoing Anthropic's `browser_toolset` advantage). Fall back seamlessly to pure pixel grounding for canvas/creative apps (Figma, Illustrator, Premiere, games).
- **On-Device Privacy Blackout Engine:** Leverage Clicky's existing `SCContentFilter(display:excludingWindows:)` pattern to exclude user-configured sensitive apps (1Password, Keychain Access, Signal, banking browsers, incognito windows) at the macOS compositor level — plus optionally black-box specific window rects on top of captured frames before encoding. Neither cloud APIs nor local logs ever see redacted windows.

#### 2. Low-Latency Action & Human-Takeover Layer
- **Synthetic Event Tagging:** Every `CGEvent` emitted by OpenSkydive sets a unique magic integer in `CGEventField.eventSourceUserData`. A lightweight `CGEvent` tap watches `.mouseMoved`, `.leftMouseDown`, `.keyDown`: any event **without** the magic tag is a physical human input and immediately pauses actuation within <5ms, yielding the cursor cleanly.
- **Configurable Cursor Kinematics:** Support `Deliberate` (smooth Bézier travel so users can follow/learn), `Balanced`, `Fast`, and `Instant` (direct warp + click for power users), plus `AXUIElementPerformAction(kAXPressAction)` for background/non-cursor clicks where supported.
- **Batched & Speculative Execution:**
  - Request **multi-action sequences** per model turn (e.g., `[click search bar, type "report", press Enter]`) — supported natively by Claude `computer_toolset_20260801`, Gemini `computer_use`, and OpenAI-compatible open-weight harnesses — cutting round-trips by 2–3×. Abort remaining actions in a batch immediately if pixel-diff or active-window checks indicate unexpected UI navigation.
  - **Speculative Prep:** On partial STT transcripts (e.g., *"open Gmail and draft..."*), Tier 0/1 can immediately bring the target app to foreground or pre-fetch its `AXUIElement` tree before the user finishes dictating the body.

#### 3. Model Routing & Provider Abstraction
All providers plug into a single internal `ActionModelProvider` interface supporting BYOK, included subscription API credits, local Apple Silicon (`MLX` / `llama.cpp`), and self-hosted GPU (`vLLM` / `SGLang`):

| Task Class | Default Local/Open-Weight Route | Default Cloud / Subscription-Credit Route | Latency Target |
| :--- | :--- | :--- | :---: |
| **App launch, window switch, known button by AX label, MCP/Shortcut** | Tier 0 Deterministic OS/AX/MCP Executor (0 LLM calls) | Same (Tier 0 local) | **<50ms** |
| **Voice conversation, intent routing, barge-in, ambient filtering** | `MiniCPM-o 4.5` (9B local) or Silero VAD + local Parakeet/Whisper + Kokoro TTS | **Gemini 3.8 Live API** (WebSocket audio+1FPS video+async tools, AI Pro/Ultra credits) | **200–500ms** |
| **Fast UI clicking, pointing, short GUI bursts** | `Mage-VL-Cowork` (4B MLX/llama.cpp) or `MAI-UI-8B` grounder | **Claude Haiku 5.5** (`computer_toolset_20260801`, $0.0006/step) or **Gemini 3.8 Flash** (`computer_use`) | **300–900ms** |
| **Multi-step desktop workflows (cross-app, creative tools)** | `Holo3-35B-A3B` (3B active MoE, ~80% OSWorld) or `ScaleCUA-Qwen3.5-9B` | **Claude Sonnet 5.5** (Max/Ultra API credits) or **Gemini 4 Argon** (Ultra API credits) | **1–2.5s / batch** |
| **Hard reasoning, stuck-loop recovery, deep software tasks** | Self-hosted `Qwen3-VL-235B-A22B` or `Holo3-35B-A3B` with reflection | **Claude Opus 5.5** (API credits), **OpenAI SIWC** (planner), or optional unmodified **`claude -p`** subprocess for coding/terminal sub-tasks | **2–5s** |

#### 4. Local Safety & Verification Kernel
Since OpenSkydive cannot rely on OpenAI's internal activation probes — and explicitly avoids cloud-side desktop surveillance — safety is enforced deterministically **inside the local executor before any HID/shell event fires**:
- **Pre-Action Policy Gate:** Inspects the proposed action against (a) active app bundle ID, (b) `AXUIElement` under the target `(x, y)` coordinate (detecting buttons labeled "Send", "Delete", "Remove", "Pay", "Confirm", "Transfer", "Authorize"), (c) browser domain allow/deny rules, and (d) shell command AST checks (if hybrid bash/code tools are enabled).
- **Target-Bound Confirmation Toast:** For high-risk actions, pauses the loop and displays a non-intrusive floating approval card directly beside the target element (`Confirm: Click "Send" in Mail [Enter / Esc]`). Re-validates that the focused window and target element did not shift while waiting for human approval (preventing clickjacking/focus-steal races).
- **Prompt Injection Defense:** Combines provider-side screenshot injection checks (Claude default / Gemini `enable_prompt_injection_detection`) with local separation of untrusted screen/DOM text from system/user instructions.

---

## 5. Phased Build Plan (MVP to Full Parity+)

*Scoped by architectural milestones, subsystems touched, and technical dependencies (without calendar time estimates).*

### Phase 1: MVP — "Actuating Clicky" (Reliable Voice/Text Desktop Control)
**Goal:** Turn `farzaa/clicky` into a working, safe, multi-step macOS computer-use agent with local open-weight models and compliant Claude/Gemini API-credit keys.

- **Subsystems Changed / Added:**
  - **Fork `farzaa/clicky` & strip mandatory Cloudflare Worker:** Add local macOS Keychain storage for BYOK API keys (Anthropic, Gemini, OpenAI-compatible local endpoint like MLX/llama.cpp/vLLM) plus an in-app guided onboarding flow showing Claude Max/Ultra and Google AI Pro/Ultra users how to claim their included monthly API credits.
  - **Build `HIDActuator` (Swift/CoreGraphics):** Implement `CGEvent` click, double-click, right-click, drag, scroll, keystroke, and shortcut injection with configurable cursor speed (`Deliberate`/`Balanced`/`Fast`/`Instant`), `eventSourceUserData` synthetic tagging, instant physical mouse/keyboard yield, and double-`Esc` kill switch.
  - **Replace `ElementLocationDetector` & single-turn `CompanionManager` with `AgentLoopEngine`:** Upgrade from deprecated `computer_20251124` to a clean provider abstraction supporting: (1) Claude `computer_toolset_20260801` (with batched `tool_use`), (2) Gemini `computer_use` (`0–999` grid scaling + `safety_decision` handling + `store=false`), and (3) OpenAI-compatible vision endpoints for local `Mage-VL-Cowork` (4B) / `Holo3-35B-A3B` / `ScaleCUA-Qwen3.5-9B`.
  - **Add Basic Local Safety & Privacy Blackout:** Implement `SCContentFilter` app exclusion list (defaulting to password managers / Keychain) and a confirmation overlay prompt for high-risk actions (using Gemini's `require_confirmation` + local AX label checks on target coordinates).
  - **Add Text Input Mode:** Allow typing requests in a floating top pill alongside existing push-to-talk, and fix `CompanionManager.swift` so streaming text/TTS starts incrementally rather than blocking on full completion.
- **Key Technical Risks & Dependencies:** macOS TCC permission stability across builds (requires consistent Developer ID / local signing identity); accurate Retina 1:1 coordinate scaling across mixed-DPI multi-monitor setups; handling batched tool-call partial failures per Anthropic's strict `tool_result` protocol.

### Phase 2: Interactive Speed & Hybrid Perception — "Collaborative Skydive"
**Goal:** Cut per-action latency by 3–5×, add Skydive-style live steering, always-on voice, and rich on-screen annotations.

- **Subsystems Changed / Added:**
  - **Extract Core Daemon:** Move the agent loop, model router, MCP host, and safety firewall into a local daemon (Rust or TypeScript) communicating with the Swift shell over a local Unix socket/WebSocket — setting up cross-platform portability.
  - **Continuous `SCStream` + Delta Engine:** Replace one-shot `SCScreenshotManager` with a persistent `SCStream` frame buffer + fast tile pixel-diffing so the agent observes settle states automatically without blind `sleep()` delays.
  - **Hybrid Perception (`AXUIElement` + Browser CDP/Extension + Tier 0 Router):** Build macOS Accessibility Tree extraction for the frontmost window and optional Chromium/Arc/Safari extension for DOM/AX indexing; route deterministic actions (app launch, menu items, labeled buttons, Apple Shortcuts, MCP tools) through Tier 0 (<50ms).
  - **Full-Duplex Voice & Live Steering:** Integrate **Gemini 3.8 Live API** (WebSocket 16 kHz PCM + 1 FPS video + non-blocking async tool calling + polite barge-in) alongside a modular local voice stack (Silero VAD + streaming STT + ambient-speech rejection + streaming Kokoro/ElevenLabs TTS) and speculative pre-action on partial transcripts.
  - **Rich Vector Annotation Canvas:** Expand `OverlayWindow.swift` beyond the single blue triangle to render circles, arrows, bounding highlights, floating text notes, and interactive checklists with hover-to-dismiss `X` buttons and customizable styles.
  - **Optional Unmodified `claude -p` Background Worker:** For users with Claude Code installed, allow delegating heavy coding/filesystem/terminal subtasks to the user's unmodified local `claude` binary while keeping GUI actions in the fast loop.
- **Key Technical Risks & Dependencies:** Managing state synchronization when users interrupt or steer mid-batch; macOS `AXUIElement` tree performance/quirks in Electron and web apps (requires depth/node-count pruning); tuning VAD + intent filtering so ambient room conversation does not trigger false actions.

### Phase 3: Full Parity+ — "Speed of Thought & Open Ecosystem"
**Goal:** Approach Skydive's interactive fluidity on open/local hardware, add temporal awareness, and expand beyond macOS.

- **Subsystems Changed / Added:**
  - **Ultra-Fast Local Inference Pipeline:** Native Apple Silicon MLX / `llama.cpp-omni` integration for `Holo3-35B-A3B` (3B active MoE), `Mage-VL-Cowork` (4B), and `MiniCPM-o 4.5` (9B) with KV-cache prefix reuse across consecutive desktop frames to push local action tick latency below 300–500ms.
  - **Temporal Ring-Buffer Tools:** Expose recent frame slices (e.g., 1–5s filmstrips) from `SCStream` to the model for time-sensitive workflows (video timeline scrubbing, watching animations/timers, live webcam interaction).
  - **Macro Distillation ("Learn & Compile"):** Automatically detect repeated multi-step GUI workflows and offer to compile them into deterministic Tier 0 scripts (Playwright, AppleScript/Shortcuts, or AX macros), delivering *faster-than-Skydive* execution at zero token cost.
  - **Cross-Platform Shells (Windows & Linux):** Implement thin native capture/overlay/HID shells (Windows DXGI Desktop Duplication + UI Automation + SendInput; Linux PipeWire/X11 + AT-SPI + uinput) connecting to the shared Phase 2 Core Daemon.
  - **Evaluation & Telemetry Harness:** Automated local benchmark suite (OSWorld-mini subset + synthetic click-latency/accuracy tests + safety confirmation regression tests) to benchmark every router/model update objectively.
- **Key Technical Risks & Dependencies:** KV-cache invalidation when screen regions change continuously; GPU/Unified Memory contention on laptops running both local VLMs and heavy creative apps (e.g., Premiere, Illustrator); platform-specific Wayland security restrictions on Linux synthetic input.

---

## Key Primary Sources Verified (December 2026)

- **OpenAI Skydive:** [Meet Skydive](https://openai.com/index/meet-skydive/) (Dec 14, 2026); [Using Skydive on your Mac](https://help.openai.com/en/articles/20001745-using-skydive-on-your-mac); [ChatGPT Learn: Skydive](https://learn.chatgpt.com/docs/features/skydive); [GPT-6.1 Terra System Card Addendum — §10 Skydive](https://deploymentsafety.openai.com/gpt-6-1-terra/introducing-skydive); OpenAI Launch Livestream Transcript (Dec 14, 2026); [VentureBeat Press Briefing & Privacy Follow-up](https://venturebeat.com/orchestration/openai-unveils-skydive-a-persistent-audio-visual-agent-that-controls-your-entire-computer-by-voice-in-near-realtime); [TechCrunch](https://techcrunch.com/2026/12/14/openais-skydive-offers-high-speed-voice-controlled-computer-use/).
- **Farza's Clicky:** [`farzaa/clicky`](https://github.com/farzaa/clicky) source audit (`AGENTS.md`, `CompanionManager.swift`, `CompanionScreenCaptureUtility.swift`, `ElementLocationDetector.swift`, `ClaudeAPI.swift`, `GlobalPushToTalkShortcutMonitor.swift`, `worker/src/index.ts`); [`jasonkneen/openclicky`](https://github.com/jasonkneen/openclicky); [HeyClicky](https://www.heyclicky.com/).
- **Open-Weight Models:** [`Hcompany/Holo3-35B-A3B`](https://huggingface.co/Hcompany/Holo3-35B-A3B); [`microsoft/Mage-VL-Cowork`](https://microsoft.github.io/Mage/cowork/); [`extreme1228/ScaleCUA-qwen3.5-osworld`](https://huggingface.co/extreme1228/ScaleCUA-qwen3.5-osworld); [MAI-UI Technical Report](https://arxiv.org/pdf/2512.22047v1); [`openbmb/MiniCPM-o-4_5`](https://huggingface.co/openbmb/MiniCPM-o-4_5); [`QwenLM/Qwen3-Omni`](https://github.com/QwenLM/Qwen3-Omni/); [OSWorld-Verified Leaderboard (Dec 2026)](https://www.benchmarkalmanac.com/benchmarks/osworld-verified/).
- **Subscriptions, APIs & ToS:** [Claude Code Legal & Compliance](https://code.claude.com/docs/en/legal-and-compliance); [Claude API Credits for Max, Ultra & Team](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers); [Google AI Studio: Ultra Plan Pilot in Eligible Apps](https://aistudio.google.com/docs/google-ai-plan-in-other-apps); [Google AI Plans & Monthly API Credits](https://aistudio.google.com/docs/google-ai-plans); [Gemini CLI ToS & FAQ](https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/tos-privacy.md); [Gemini 3.8 Live Developer Guide](https://docs.cloud.google.com/gemini/platform/models/guides/gemini-3-8-live); [Computer Use APIs Compared (Nov 2026)](https://9io.ai/blog/computer-use-apis-compared).
