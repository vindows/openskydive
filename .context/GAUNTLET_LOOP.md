# OpenSkydive — Gauntlet Loop Protocol & Audit Ledger

This document captures the exact **Gauntlet Loop** engineering workflow used to build and harden OpenSkydive across Milestones 1, 2, and 3, along with every issue caught and resolved by the independent Blind Critics.

---

## 1. The Gauntlet Loop Technique

For every milestone (or major feature change):

1. **Build Phase (Builder Agents):**
   - Implement the milestone's subsystems across `@openskydive/protocol`, `@openskydive/daemon`, `local-mlx-sidecar`, `macos-app`, and `@openskydive/desktop-harness` (including a live end-to-end Chrome/X11 dogfood script).
   - Run `pnpm -r build && pnpm -r typecheck && pnpm -r test`, Python `unittest`, and the live dogfood script.
2. **Blind Critic Phase (Fresh-Context Adversarial Auditor):**
   - Spawn an **independent subagent with zero shared conversational context** (a "Blind Critic") given only the repository path, the milestone spec, and strict zero-trust rules:
     - Must read the actual source code directly (never trust builder claims).
     - Must execute `pnpm -r build`, `pnpm -r typecheck`, `pnpm -r test`, Python tests, and live dogfood suites itself with **all cloud API keys unset** (pure-local verification).
     - Must visually inspect live Web Console & target-app screenshots.
     - Must check for leaked background processes (`google-chrome`, `server.py`, daemon) and git hygiene (`node_modules/`, `dist/`, `__pycache__/`).
     - Must classify every finding as **P0** (broken/security/crash), **P1** (major functional or contract defect), or **P2** (hardening/edge-case gap), and return a binary **PASS** or **FAIL** verdict (PASS requires zero P0 and zero P1).
3. **Hardening & Re-Verification Phase:**
   - Fix **all** P0, P1, and P2 findings surgically, add targeted regression unit tests for each fixed bug, and re-run the entire verification suite (unit tests + all prior milestone dogfood scripts + new milestone dogfood script).
   - Repeat the Blind Critic pass until PASS with zero P0/P1 findings, then commit cleanly before moving to the next milestone.

---

## 2. Complete Audit History (Milestones 1–3)

### Milestone 1 — Core Daemon, macOS Swift Shell, Safety Kernel & Web Console
- **Blind Critic Round 1A -> FAIL:** Caught initial integration/contract gaps across provider routing, Web Console live bindings, and dogfood harness edge cases.
- **Fixes Applied:** Hardened `SafetyEngine` target-bound SHA-256 fingerprinting and focus-drift rejection, verified `SCContentFilter` privacy blackout stripping both image & AX nodes for 1Password (`com.agilebits.onepassword7`), verified `<20ms` physical human-takeover abort (`0.8ms` measured), and verified Web Console REST + WebSocket live controls.
- **Blind Critic Round 1B -> PASS:** `37/37` TS tests, `6/6` live Chrome `dogfood:m1`, visual Web Console screenshot check passed. Committed (`1de4954`).

### Milestone 2 — Skydive Feel (Continuous Frame-Diff, Live Voice/Barge-In, Vector Overlays, Escape Hatches)
- **Blind Critic Round 2A -> FAIL:** Caught edge cases in compound voice navigation (`Task Board` AX link + `/tasks` fallback), mid-flight turn cancellation races, and Web Console overlay dismissal synchronization.
- **Fixes Applied:** Added monotonic `turnId` cancellation checks, hardened `VoiceStreamEngine` ambient rejection vs. directed command + speculative partial-utterance prep + live mid-flight barge-in steering, synchronized `AnnotationManager` vector overlays & progressive checklist dismiss across DOM/WebSocket/REST, and verified `ClaudeCliWorker` compliance (unmodified `claude` binary, strips `ANTHROPIC_API_KEY`, never reads `~/.claude/.credentials.json`).
- **Blind Critic Round 2B -> PASS:** `51/51` TS tests, `6/6` `dogfood:m1`, `5/5` live Chrome `dogfood:m2`, visual overlay screenshot check passed. Committed (`038fea0`).

### Milestone 3 — Fast Local MacBook Mode & Trajectory-to-Macro Compilation
- **Blind Critic Round 3 -> FAIL (All functional tests passed `59/59` TS, `13/13` Python, `16/16` live Chrome dogfood; flagged 2 P1 + 5 P2 gaps):**
  1. **P1 #1 — Git Hygiene:** `openskydive/` lacked `.gitignore` and had tracked `node_modules/` and `dist/` artifacts from earlier commits.
     - *Fix:* Added `openskydive/.gitignore` and ran `git rm -r --cached` across all `node_modules/`, `dist/`, and `__pycache__/` paths; verified zero tracked build artifacts.
  2. **P1 #2 — Spurious Local Escalation on Unsettled UI / Ambient Speech (`local-escalation.ts`):** `shouldEscalateDecision()` previously computed `Math.min(reflex.addressedToAgent, reflex.uiSettled)` for `system2_planner`, falsely escalating whenever `uiSettled` was low during page transitions (`0.22`) or `addressedToAgent` was low on ambient speech (`0.08`).
     - *Fix:* Added optional `recommendedTierConfidence` to `ReflexResultSchema` (`packages/protocol/src/index.ts`), populated it from `tierAns.confidence` in `LocalMlxDecisionProvider.reflex` (`packages/daemon/src/providers/decision.ts`), and updated `shouldEscalateDecision()` to gate on `recommendedTierConfidence < this.confidenceThreshold`. Verified in live `dogfood:m3`: Scenario 1 now records **0 spurious escalations** (`escalationsBefore: 0`), while Scenario 2 cleanly escalates on `0.42 < 0.78`.
  3. **P2 #1 — Cross-App Macro Misfire Risk (`macro-compiler.ts`):** Previously assigned `appPriority = 0` on bundle ID mismatch instead of skipping, allowing hardcoded coordinates from App A to replay in App B if no other macro matched.
     - *Fix:* Changed `MacroCompiler.match()` to `continue` (skip) whenever both `queryBundle` and `macroBundle` are present and do not match.
  4. **P2 #2 — Stale MLX Health Status When URL Cleared (`server.ts`):** `GET /api/local/status` skipped `checkMlxHealth()` when `LOCAL_MLX_URL` was cleared, leaving stale `mlxHealthy` / `mlxLoadedModels`.
     - *Fix:* Call `await localEscalation.checkMlxHealth(mlxUrl)` unconditionally so empty URL resets state cleanly.
  5. **P2 #3 — MLX Sidecar Thread Safety & Native VLM Input Formatting (`mlx_backends.py`):** Lazy model loaders were unlocked under `ThreadingHTTPServer`, `_mlx_single_token_logprobs` dropped extra VLM kwargs (e.g., `image_grid_thw`), and `_mlx_generate_cua_json` skipped `mlx_vlm.prompt_utils.apply_chat_template`.
     - *Fix:* Guarded `_ensure_mlx_scorer`, `_ensure_mlx_grounder`, and `_ensure_mlx_cua` with `with self._lock:`, forwarded extra kwargs from `prepare_inputs`, and applied `apply_chat_template` with safe fallback.
  6. **P2 #4 — macOS Swift Custom URL Clobber & Stale Loaded Models (`MenuBarController.swift`, `DaemonIPCClient.swift`):** Both `"Enable Local MLX Mode"` toggles hardcoded `defaultLocalMlxURL`, and `.status` WebSocket frames didn't refresh `localLoadedModels` after memory-pressure unload/reload.
     - *Fix:* Preserved `ipcClient.localMlxURLString` (defaulting only when empty) and invoked `refreshLocalStatus()` on `.status` frames carrying `localModelsEnabled`.
  7. **P2 #5 — Permanent Failure Latch (`local-escalation.ts`):** `isCloudEscalationForced()` stayed latched forever after 2 consecutive failures unless manually toggled.
     - *Fix:* Added a 30-second cooldown (`failureCooldownMs = 30_000`) for half-open retry recovery.
- **Final Verification After Round 3 Fixes -> ALL PASS:**
  - `60/60` TypeScript tests (including new regression tests for all P1/P2 fixes), `13/13` Python tests, `6/6` `dogfood:m1`, `5/5` `dogfood:m2`, `5/5` `dogfood:m3`, `0` leaked processes, clean git index.

---

## 3. Running Future Gauntlet Rounds (e.g., macOS Native Build / M4)

When picking up on a new account or MacBook:
1. Read `.context/HANDOFF.md` and this file first.
2. Make changes in a feature branch.
3. Run a fresh-context Blind Critic review targeting macOS Xcode compilation, real TCC permissions, real Apple Silicon MLX weights, or new M4 features.
4. Append the new round's findings & fixes to Section 2 of this file so project memory stays unbroken in Git.
