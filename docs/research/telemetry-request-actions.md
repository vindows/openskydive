# OpenSkydive Telemetry Audit: Requests vs. Actions

**Captured:** Thu Dec 17, 2026, 1:15 PM PST (America/Los_Angeles, UTC-8)  
**Sources (read-only):**
- `/Users/vinod/.openskydive/telemetry/traces.jsonl` (117 events, 15 distinct turn traces, 20 non-turn macOS events)
- `GET http://127.0.0.1:4789/api/telemetry/summary?turns=50` (`bufferedEvents: 117`, `errorCount: 0`, `enabled: true`)

> **Retention note:** Prior to commit `c877141a`, `./scripts/test-macos-live.sh` called `DELETE /api/telemetry/traces` at startup, so `traces.jsonl` begins at **1:09:24 PM PST** after that run. `test-macos-live.sh` now preserves `traces.jsonl` by default unless `--clear-traces` is passed. Earlier pre-fix failure patterns observed during this session (before the reset) are summarized in Section 4 for completeness.  
> **Redaction:** Zero secret values are included. Personal window titles and screen details are summarized at a high level.

---

## 1. Executive Summary

- **Total traces currently in `traces.jsonl`:** 15 distinct turns (`traceId`s) across 3 daemon restarts (`turnId` counter resets to `1` on daemon restart; see Telemetry Grouping Note below).
- **Live user voice turns captured:** 2 (`"What are you trying to do right now?"`, `"Can you open text it?"`).
- **Live acoustic voice test turn:** 1 (`"Open reminders"` via real mic + `SFSpeechRecognizer`).
- **Automated E2E turns:** 12 (3 passes of the 4-command battery: Reminders launch, `example.com`, `scroll down`, visual Q&A).
- **Key mismatches & findings highlighted below:**
  1. **STT mishearing + vision fallback click (`trace a02400b1`, 1:14:35 PM PST):** User said what was almost certainly *"Can you open TextEdit?"*, transcribed by macOS `SFSpeechRecognizer` as `"Can you open text it?"`. Because `"text it"` is not in `KNOWN_APPS` (nor is `"textedit"` / `"text edit"`), Tier 0 missed, Tier 2 vision planned `Click (left) (2343, 1211)` in Xcode, and the turn was then aborted (`new_instruction`) when the next E2E command arrived 10 seconds later.
  2. **Double-speak on visual Q&A before `orchestrator.ts` fix (`trace 9634d3b0`, 1:13:14 PM PST):** The free vision model returned `[speak]` without a trailing `done` action on loop 1, causing a redundant 2nd cloud call and a 2nd spoken response (`11.7s` total). Fixed in commit `c877141a`; subsequent run (`trace 08db9e0b`, 1:14:49 PM PST) completed in 1 loop (`5.75s`).
  3. **`turnId` collision in `/api/telemetry/summary` across daemon restarts:** `/api/telemetry/summary` groups recent turns by numeric `turnId` instead of `traceId`, so turns from different daemon sessions with the same `turnId` (`1..5`) merge together (10 grouped entries vs. 15 distinct `traceId`s in `traces.jsonl`).
  4. **All 5 macOS permissions granted:** `screenRecording`, `accessibility`, `inputMonitoring`, `microphone`, and `speechRecognition` all reported `"granted"` on every connect.

---

## 2. Side-by-Side Breakdown: Live User & Acoustic Voice Requests

| Time (PST) | Trace / Turn | Origin | Transcript / Request | Active App | Routing Path | Action(s) Executed | Duration | Status & Match Assessment |
|---|---|---|---|---|---|---|---|---|
| 1:12:55 PM | `e8e74a7a` (turn 1) | Live mic + `SFSpeechRecognizer` (`say` test) | `"Open reminders"` | Finder | `tier0_deterministic` (`hit:focus_app`) | `Focus Reminders` (`macos.hid`, 27.9 ms) | 540 ms | **MATCH** — clean Tier 0 launch, returned to `idle` |
| 1:14:12 PM | `43e77394` (turn 6) | Live user voice (`macos.voice`) | `"What are you trying to do right now?"` | Xcode | `tier0:miss` -> `tier1:local-heuristic` -> `tier2:openrouter` (`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`) | `Speak`: described inspecting the OpenSkydive Xcode project navigator & console (0 clicks) | 4,161 ms | **MATCH** — answered verbally without clicking anything |
| 1:14:35 PM | `a02400b1` (turn 1) | Live user voice (`macos.voice`) | `"Can you open text it?"` *(likely intended: "TextEdit")* | Xcode | `tier0:miss` -> `tier2:openrouter` (`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`) | `Click (left) (2343, 1211)` (`macos.hid`, 370.3 ms) | 10,231 ms | **MISMATCH / ABORTED** — (1) macOS STT heard `"text it"` instead of `"TextEdit"`; (2) `TextEdit` is not in `KNOWN_APPS`; (3) vision planner clicked screen coords instead of focusing an app; (4) aborted by `new_instruction` when automated test started |

---

## 3. Side-by-Side Breakdown: Automated Live E2E Verification Turns

| Time (PST) | Trace / Turn | Request (`source: voice`) | Active App | Routing Path | Action(s) Executed | Duration | Status & Assessment |
|---|---|---|---|---|---|---|---|
| 1:09:24 PM | `438d5296` (turn 8) | `"Can you open the Apple reminders app?"` | Comet | `tier0_deterministic` (`hit:focus_app`) | `Focus Reminders` | 324 ms | **MATCH** — Reminders frontmost |
| 1:09:26 PM | `2002b743` (turn 9) | `"go to https://example.com"` | Reminders | `tier0_deterministic` (`hit:open_url`) | `Open URL https://example.com/` | 379 ms | **MATCH** — opened cleanly |
| 1:09:28 PM | `527754fb` (turn 10) | `"scroll down"` | Comet | `tier0_deterministic` (`hit:scroll`) | `Scroll (dx: 0, dy: 300)` | 798 ms | **MATCH** — no takeover abort |
| 1:09:29 PM | `f594cad9` (turn 11) | `"What do you see on the screen?"` | Comet | `tier0:miss` -> `tier1:local-heuristic` (`spoken_answer_only`) -> `tier2:openrouter` (`nemotron-3-nano-omni:free`) | `Speak`: described browser windows, `example.com`, video window, desktop widgets (0 clicks) | 5,547 ms | **MATCH** — accurate vision answer, no clicks |
| 1:13:09 PM | `848a5656` (turn 2) | `"Can you open the Apple reminders app?"` | Comet | `tier0_deterministic` (`hit:focus_app`) | `Focus Reminders` | 925 ms | **MATCH** |
| 1:13:11 PM | `5b00e02d` (turn 3) | `"go to https://example.com"` | Reminders | `tier0_deterministic` (`hit:open_url`) | `Open URL https://example.com/` | 703 ms | **MATCH** |
| 1:13:13 PM | `3d971187` (turn 4) | `"scroll down"` | Comet | `tier0_deterministic` (`hit:scroll`) | `Scroll (dx: 0, dy: 300)` | 948 ms | **MATCH** |
| 1:13:14 PM | `9634d3b0` (turn 5) | `"What do you see on the screen?"` | Comet | `tier0:miss` -> `tier2:openrouter` (2 loops: `nemotron-3-nano-omni:free`, then `nemotron-3.5-super-vl:free`) | `Speak` executed **twice** (0 clicks) | 11,705 ms | **MINOR MISMATCH (FIXED)** — model omitted `done` on loop 1, causing redundant 2nd call & double-speak; fixed in `orchestrator.ts` (`c877141a`) |
| 1:14:45 PM | `e910b224` (turn 2) | `"Can you open the Apple reminders app?"` | Xcode | `tier0_deterministic` (`hit:focus_app`) | `Focus Reminders` | 569 ms | **MATCH** (post-`fb11137` rebuild) |
| 1:14:47 PM | `5cc054b7` (turn 3) | `"go to https://example.com"` | Reminders | `tier0_deterministic` (`hit:open_url`) | `Open URL https://example.com/` | 469 ms | **MATCH** (post-`fb11137` rebuild) |
| 1:14:49 PM | `9a8284dc` (turn 4) | `"scroll down"` | Comet | `tier0_deterministic` (`hit:scroll`) | `Scroll (dx: 0, dy: 300)` | 500 ms | **MATCH** (post-`fb11137` rebuild) |
| 1:14:49 PM | `08db9e0b` (turn 5) | `"What do you see on the screen?"` | Comet | `tier0:miss` -> `tier2:openrouter` (1 loop: `nemotron-3.5-super-vl:free`) | `Speak`: described Comet (`example.com`), secondary browser/video windows, dock (0 clicks) | 5,752 ms | **MATCH** — single-loop verbal answer; 0 lingering `cursor_point` annotations |

---

## 4. Non-Turn macOS Client Events (`macos.voice`, `macos.permissions`, `macos.keychain_sync`)

| Time (PST) | Event Kind | Name | Status | Key Details (Redacted) |
|---|---|---|---|---|
| 1:09:50 PM | `macos.voice` | `voice_capture_started` | `ok` | `mode: push_to_talk`, `manualDictation: true`, `microphone: granted`, `speechRecognition: granted` |
| 1:09:50 PM | `macos.voice` | `voice_engine_started` | `ok` | `hwSampleRate: 24000`, `hwChannels: 1`, `recognizerAvailable: true` |
| 1:09:54 PM | `macos.voice` | `voice_empty_cancelled` | `warn` | Clean auto-cancel after silence/noise with no transcript |
| 1:12:35 PM | `macos.permissions` | `socket_connected` | `ok` | All 5 permissions `granted`; Keychain synced key name: `OPENCODE_API_KEY` |
| 1:12:48 PM | `macos.voice` | `voice_capture_started` / `voice_engine_started` | `ok` | `24000 Hz`, `1 ch`, `recognizerAvailable: true` |
| 1:12:55 PM | `macos.voice` | `voice_final_transcript` | `ok` | `transcript: "Open reminders"` |
| 1:14:07 PM | `macos.voice` | `voice_capture_started` / `voice_engine_started` | `ok` | Live user voice trigger |
| 1:14:12 PM | `macos.voice` | `voice_final_transcript` | `ok` | `transcript: "What are you trying to do right now?"` |
| 1:14:22 PM | `macos.permissions` | `socket_connected` | `ok` | All 5 permissions `granted` after daemon restart |
| 1:14:30 PM | `macos.voice` | `voice_capture_started` / `voice_engine_started` | `ok` | Live user voice trigger |
| 1:14:35 PM | `macos.voice` | `voice_final_transcript` | `ok` | `transcript: "Can you open text it?"` |
| 1:14:37 PM | `macos.permissions` | `socket_connected` | `ok` | All 5 permissions `granted` after `fb11137` app relaunch |

---

## 5. Earlier Session Failures Observed Before Fixes (Pre-1:09 PM PST)

These occurred earlier in the live-test loop before the fixes in `c877141a` (and were cleared by the old `DELETE /api/telemetry/traces` call in `test-macos-live.sh`):

1. **Cloud AI `HTTP 401: Invalid credential` on `"What do you see on the screen?"` (12:58 PM PST):**
   - **Root cause:** The Keychain secret saved under `OPENCODE_API_KEY` is an OpenRouter API key (`sk-or-...`), not an OpenCode key, and the OpenRouter account currently has `$0` paid credits (`HTTP 402` on paid models).
   - **Fix shipped (`c877141a`):** Auto-detect `sk-or-` keys in `DeepSeekPlannerProvider`, route to `https://openrouter.ai/api/v1/chat/completions`, fall back on `402/404/429` to OpenRouter's free vision router (`openrouter/free` / `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`), skip OpenCode System-1 Jev (`isConfigured() = false`), and point `/api/opencode/usage` to OpenRouter's `/api/v1/auth/key`.
2. **False self-takeover aborts on `open_url` and `scroll` (1:07 PM PST):**
   - **Root cause:** `SyntheticMouseTracker` only tracked the last 2 points over 160 ms, and `takeoverMonitor.isAgentActing` stayed `true` during the 420 ms `waitForSettledSnapshot` window after the physical action had already finished.
   - **Fix shipped (`c877141a`):** Expanded `SyntheticMouseTracker` to retain 48 trajectory samples over 450 ms (including cursor start) and release `isAgentActing` right after the final HID action completes.
3. **Daemon stayed stuck in `state: "listening"` after empty voice cancel (1:09 PM PST):**
   - **Fix shipped (`c877141a`):** `VoiceStreamEngine` now calls `orchestrator.setIdle("Idle")` on empty finalized audio chunks when state is `"listening"`.

---

## 6. Follow-Up Opportunities Identified From Telemetry (Not Yet Changed — Paused)

1. **Add `TextEdit` (and common macOS utilities like `TextEdit`, `Dictionary`, `QuickTime`, `Stickies`, `Voice Memos`) to `KNOWN_APPS` in `tier0.ts`**, plus phonetic STT aliases or fuzzy app matching so `"text edit"` / `"text it"` doesn't fall through to random screen clicks.
2. **Group `/api/telemetry/summary` turns by `traceId` instead of `turnId`** so daemon restarts don't merge unrelated turns that share the same numeric `turnId`.
3. **API key note for the user:** The saved `OPENCODE_API_KEY` is currently an OpenRouter free-tier key (`$0` purchased credits; 50 free requests/day). Vision works right now via OpenRouter's free vision fallback, and will automatically use `deepseek/deepseek-v4.1-flash` if credits are added to OpenRouter — or switch to OpenCode Go / Anthropic / Gemini / OpenAI if a key for those providers is added.
