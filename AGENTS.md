# OpenSkydive — Agent Instructions (`AGENTS.md`)

This file is the cold-start entrypoint for any coding agent (Cursor, Claude Code, Codex, OpenCode, etc.) picking up **OpenSkydive** on any machine or account.

## Read First (Full Context & Intelligence)

1. **[`.context/HANDOFF.md`](./.context/HANDOFF.md)** — Complete project dossier: original user goals, architecture map, key technical/compliance decisions, current status, verification commands, and remaining real-hardware next steps.
2. **[`.context/GAUNTLET_LOOP.md`](./.context/GAUNTLET_LOOP.md)** — The Gauntlet Loop methodology (Builder + fresh-context Blind Critic rounds) and the full M1/M2/M3 audit history so you never re-introduce resolved bugs.
3. **[`docs/research/skydive-architecture-review.md`](./docs/research/skydive-architecture-review.md)** — Primary research on OpenAI Skydive (Dec 14, 2026), `farzaa/clicky` source audit, 2026 open-weight CUA/omni models, and Claude/Gemini ToS & API-credit mechanics.
4. **[`docs/research/openskydive-build-plan.md`](./docs/research/openskydive-build-plan.md)** — Deep evaluation of System 1 Decision Models (`jev-1.14`, `gemini-decision-1`, `gpt-6-luna-decision`), OpenCode Go, DeepSeek V4.1 Flash, fast Apple Silicon MLX models, and the 3-milestone build plan.
5. **[`.context/dogfood-reports/`](./.context/dogfood-reports/)** — Verified JSON outputs from live end-to-end X11 + real Chrome dogfooding across Milestones 1, 2, and 3.

## Hard Invariants (Never Violate)

- **No Banned OAuth Spoofing:** Never build Claude.ai OAuth spoofing, `setup-token` boxes, Gemini CLI OAuth, or Antigravity wrapping. Use official Claude Max/Ultra/Team Console API credits (`ANTHROPIC_API_KEY` + `computer_toolset_20260801`), official Google AI Pro/Ultra monthly API credits (`GEMINI_API_KEY`), OpenCode Go (`OPENCODE_API_KEY`), OpenAI official SIWC PKCE OAuth (`dynamic_agent_client`), or unmodified local `claude -p` (stripping `ANTHROPIC_API_KEY` from child env and never reading `~/.claude/.credentials.json`).
- **Safety Firewall Always Enforced:** Every action — including replayed steps inside compiled macros (`macro_compiled`) — must pass `SafetyEngine` target-bound confirmation checks (`appBundleId` + `windowTitle` + SHA-256 `targetFingerprint`). Never bypass safety for speed.
- **No Spurious Escalations:** `LocalEscalationController.shouldEscalateDecision()` must gate on actual model certainty (`recommendedTierConfidence`, `selectedAxConfidence`, `box.confidence`), never on raw `uiSettled` or `addressedToAgent` probabilities.
- **No Cross-App Macro Misfires:** `MacroCompiler.match()` must skip macros whose `appBundleId` does not match the active app when both are present.
- **Zero-Dependency Python Sidecar:** `local-mlx-sidecar/server.py` and `mlx_backends.py` must boot cleanly on standard Python 3.12 with zero external pip packages (auto-detecting `mlx_vlm` / `moondream` on Apple Silicon and falling back to the deterministic CPU reference backend on Linux).
- **macOS TCC Warning:** Never run ad-hoc `xcodebuild` over a signed Xcode build on macOS — changing the signing identity invalidates macOS Screen Recording, Accessibility, and Input Monitoring TCC grants. Always rebuild via Xcode with the same Apple Development Signing Team.
- **Build Order & Repo Hygiene:** Run `pnpm -r build` before `pnpm -r typecheck` when `@openskydive/protocol` changes. Never commit `node_modules/`, `dist/`, `__pycache__/`, `.pyc`, or secrets.

## Fast Verification Loop

```bash
pnpm -r build && pnpm -r typecheck && pnpm -r test
python3 -m unittest discover -s local-mlx-sidecar/tests -v
pnpm dogfood:m1 && pnpm dogfood:m2 && pnpm dogfood:m3
```
