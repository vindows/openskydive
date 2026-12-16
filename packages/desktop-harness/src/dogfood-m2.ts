import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createDaemonServer, type DaemonServerInstance } from "@openskydive/daemon";
import type { OverlayAnnotation } from "@openskydive/protocol";
import { CdpClient } from "./cdp-client.js";
import { DesktopHarnessClient } from "./harness-client.js";
import { startTargetAppsServer } from "./target-apps-server.js";

const OUTPUT_DIR = "/tmp/openskydive-dogfood";
const DAEMON_PORT = Number(process.env.OPENSKYDIVE_DAEMON_PORT ?? 4789);
const DAEMON_HTTP_URL = process.env.OPENSKYDIVE_DAEMON_URL ?? `http://127.0.0.1:${DAEMON_PORT}`;
const DAEMON_WS_URL = DAEMON_HTTP_URL.replace(/^http/, "ws") + "/ws?role=actuator";

interface ScenarioResult {
  id: string;
  name: string;
  passed: boolean;
  durationMs: number;
  screenshotPath: string;
  details: Record<string, unknown>;
  error?: string;
}

interface StreamStatusNormalized {
  raw: Record<string, unknown>;
  totalFramesIngested: number;
  fps: number;
  changedTileRatio: number;
  settled: boolean;
  voiceMode: string;
  bargeInCount: number;
  ignoredAmbientCount: number;
  speculativePrepCount: number;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to allocate port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function httpCheck(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve((res.statusCode ?? 500) < 500);
    });
    req.on("error", () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function checkExternalDaemonHealth(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (res.status !== 200) return false;
    const body = (await res.json()) as { ok?: boolean; service?: string };
    return body?.service === "@openskydive/daemon";
  } catch {
    return false;
  }
}

async function getStreamStatus(baseUrl: string): Promise<StreamStatusNormalized> {
  const res = await fetch(`${baseUrl}/api/stream/status`);
  if (!res.ok) {
    throw new Error(`GET /api/stream/status returned HTTP ${res.status}`);
  }
  const raw = (await res.json()) as Record<string, unknown>;
  const rawFrameStream = raw.frameStream ?? raw.stream ?? raw;
  const rawVoiceStream = raw.voiceStream ?? raw.voice ?? raw;
  const frameStream =
    rawFrameStream && typeof rawFrameStream === "object"
      ? (rawFrameStream as Record<string, unknown>)
      : raw;
  const voiceStream =
    rawVoiceStream && typeof rawVoiceStream === "object"
      ? (rawVoiceStream as Record<string, unknown>)
      : raw;

  const num = (...vals: unknown[]): number => {
    for (const v of vals) {
      if (typeof v === "number" && Number.isFinite(v)) return v;
    }
    return 0;
  };

  const bool = (...vals: unknown[]): boolean => {
    for (const v of vals) {
      if (typeof v === "boolean") return v;
    }
    return true;
  };

  const str = (...vals: unknown[]): string => {
    for (const v of vals) {
      if (typeof v === "string" && v.length > 0) return v;
    }
    return "push_to_talk";
  };

  return {
    raw,
    totalFramesIngested: num(frameStream.totalFramesIngested, raw.totalFramesIngested),
    fps: num(
      frameStream.estimatedFps,
      frameStream.fps,
      frameStream.currentFps,
      raw.estimatedFps,
      raw.fps,
    ),
    changedTileRatio: num(
      frameStream.lastChangedTileRatio,
      frameStream.changedTileRatio,
      raw.lastChangedTileRatio,
      raw.changedTileRatio,
    ),
    settled: bool(frameStream.settled, frameStream.uiSettled, raw.settled, raw.uiSettled),
    voiceMode: str(voiceStream.mode, voiceStream.voiceMode, raw.voiceMode, raw.mode),
    bargeInCount: num(voiceStream.bargeInCount, raw.bargeInCount),
    ignoredAmbientCount: num(voiceStream.ignoredAmbientCount, raw.ignoredAmbientCount),
    speculativePrepCount: num(voiceStream.speculativePrepCount, raw.speculativePrepCount),
  };
}

async function stopChromeProcess(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(giveUpTimer);
      resolve();
    };

    proc.once("exit", done);
    proc.once("close", done);

    try {
      proc.kill("SIGTERM");
    } catch {
      done();
      return;
    }

    const killTimer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // already exited
        }
      }
    }, 3000);
    killTimer.unref?.();

    const giveUpTimer = setTimeout(done, 5000);
    giveUpTimer.unref?.();
  });
}

async function removeDirWithRetry(dirPath: string, retries = 6): Promise<void> {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch {
      if (attempt < retries - 1) {
        await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
      }
    }
  }
}

async function launchChrome(cdpPort: number): Promise<{ proc: ChildProcess; userDataDir: string }> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openskydive-chrome-m2-"));
  const chromeBin = process.env.CHROME_BIN ?? "google-chrome";
  const useX11 = Boolean(process.env.DISPLAY) && process.env.OPENSKYDIVE_HEADLESS !== "1";

  const args = [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--window-size=1280,800",
    "--window-position=40,40",
    ...(useX11 ? [] : ["--headless=new"]),
    "about:blank",
  ];

  const proc = spawn(chromeBin, args, {
    env: { ...process.env, DISPLAY: process.env.DISPLAY ?? ":1" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await httpCheck(`http://127.0.0.1:${cdpPort}/json/version`)) {
      return { proc, userDataDir };
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  await stopChromeProcess(proc);
  await removeDirWithRetry(userDataDir);
  throw new Error(`Chrome failed to open CDP port ${cdpPort} within 15s`);
}

async function saveScreenshot(cdp: CdpClient, filename: string): Promise<string> {
  const shot = await cdp.captureScreenshot("png");
  const fullPath = path.join(OUTPUT_DIR, filename);
  fs.writeFileSync(fullPath, Buffer.from(shot.imageBase64, "base64"));
  return fullPath;
}

async function run(): Promise<void> {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const targetApps = await startTargetAppsServer(0);
  const cdpPort = await getFreePort();
  let daemonInstance: DaemonServerInstance | null = null;
  let daemonMode: "external" | "in-process" = "external";

  const daemonAlreadyRunning = await checkExternalDaemonHealth(DAEMON_HTTP_URL);
  if (!daemonAlreadyRunning) {
    daemonMode = "in-process";
    daemonInstance = await createDaemonServer({ port: DAEMON_PORT });
  }

  const { proc: chromeProc, userDataDir } = await launchChrome(cdpPort);
  const cdp = new CdpClient({ cdpPort });
  await cdp.connect();

  const harness = new DesktopHarnessClient({
    daemonWsUrl: DAEMON_WS_URL,
    cdp,
    screenshotFormat: "jpeg",
    screenshotQuality: 80,
  });
  await harness.connect();

  const results: ScenarioResult[] = [];
  const suiteStartedAt = new Date().toISOString();

  try {
    // ------------------------------------------------------------------
    // Scenario 1: Continuous Frame-Diff & Auto-Settle
    // ------------------------------------------------------------------
    {
      const t0 = performance.now();
      let passed = false;
      let error: string | undefined;
      let details: Record<string, unknown> = {};
      let screenshotPath = "";
      try {
        await cdp.navigate(`${targetApps.url}/canvas`, 350);
        const beforeStatus = await getStreamStatus(DAEMON_HTTP_URL);

        harness.startStreaming(5);
        await new Promise((r) => setTimeout(r, 420));

        // Click the real animated transition button on /canvas
        const btnRect = await cdp.evaluate<{ x: number; y: number } | null>(`(() => {
          const btn = document.getElementById('trigger-animation-btn');
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`);
        if (!btnRect) {
          throw new Error("Could not find #trigger-animation-btn on /canvas");
        }
        await cdp.click(btnRect.x, btnRect.y, "left", 1);

        let maxObservedDiff = 0;
        let sawUnsettled = false;
        let latestStatus = beforeStatus;

        const pollDeadline = Date.now() + 4500;
        while (Date.now() < pollDeadline) {
          await new Promise((r) => setTimeout(r, 90));
          latestStatus = await getStreamStatus(DAEMON_HTTP_URL);
          if (latestStatus.changedTileRatio > maxObservedDiff) {
            maxObservedDiff = latestStatus.changedTileRatio;
          }
          if (!latestStatus.settled) {
            sawUnsettled = true;
          }
          const animState = await cdp.evaluate<{ animating: boolean; runs: number }>(
            `({ animating: Boolean(window.__CANVAS_STATE__?.animating), runs: window.__CANVAS_STATE__?.animationRuns || 0 })`,
          );
          const framesIngested = latestStatus.totalFramesIngested;
          const framesDelta = framesIngested - beforeStatus.totalFramesIngested;
          if (
            !animState.animating &&
            animState.runs >= 1 &&
            framesIngested >= 4 &&
            framesDelta >= 4 &&
            maxObservedDiff > 0 &&
            latestStatus.settled
          ) {
            break;
          }
        }

        harness.stopStreaming();
        screenshotPath = await saveScreenshot(cdp, "m2-01-continuous-frame-diff.png");

        passed =
          latestStatus.totalFramesIngested >= 4 &&
          maxObservedDiff > 0 &&
          latestStatus.settled === true;

        details = {
          totalFramesIngestedBefore: beforeStatus.totalFramesIngested,
          totalFramesIngestedAfter: latestStatus.totalFramesIngested,
          estimatedFps: latestStatus.fps,
          maxObservedChangedTileRatio: Number(maxObservedDiff.toFixed(4)),
          finalChangedTileRatio: latestStatus.changedTileRatio,
          sawUnsettled,
          finalSettled: latestStatus.settled,
        };
      } catch (err) {
        harness.stopStreaming();
        error = err instanceof Error ? err.message : String(err);
      }
      results.push({
        id: "m2_scenario_1_continuous_frame_diff_settle",
        name: "Continuous Frame-Diff & Auto-Settle (5 FPS)",
        passed,
        durationMs: Math.round(performance.now() - t0),
        screenshotPath,
        details,
        error,
      });
    }

    // ------------------------------------------------------------------
    // Scenario 2: Hands-Free Ambient Speech Rejection vs. Directed Command
    // ------------------------------------------------------------------
    {
      const t0 = performance.now();
      let passed = false;
      let error: string | undefined;
      let details: Record<string, unknown> = {};
      let screenshotPath = "";
      try {
        await cdp.navigate(`${targetApps.url}/tasks`, 350);
        await harness.pushFrame();

        const modeRes = await fetch(`${DAEMON_HTTP_URL}/api/voice/mode`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "hands_free" }),
        });
        if (!modeRes.ok) {
          throw new Error(`POST /api/voice/mode returned HTTP ${modeRes.status}`);
        }

        const beforeStatus = await getStreamStatus(DAEMON_HTTP_URL);
        const tasksBefore = await cdp.evaluate<string[]>(
          `Array.from(document.querySelectorAll('#task-list .task-title')).map(e => e.textContent.trim())`,
        );

        // 1) Send ambient utterance — must be ignored with zero DOM mutations
        harness.sendAudioChunk({
          transcriptPartial: "hey Sarah did you see the game last night",
          isFinal: true,
          rmsLevel: 0.25,
        });

        let afterAmbientStatus = beforeStatus;
        const ambientDeadline = Date.now() + 2000;
        while (Date.now() < ambientDeadline) {
          await new Promise((r) => setTimeout(r, 100));
          afterAmbientStatus = await getStreamStatus(DAEMON_HTTP_URL);
          if (afterAmbientStatus.ignoredAmbientCount >= Math.max(1, beforeStatus.ignoredAmbientCount + 1)) {
            break;
          }
        }

        const tasksAfterAmbient = await cdp.evaluate<string[]>(
          `Array.from(document.querySelectorAll('#task-list .task-title')).map(e => e.textContent.trim())`,
        );

        // 2) Send directed voice command — must execute and mutate Chrome DOM!
        const turnDonePromise = harness.waitForTurnCompleted(undefined, 15000);
        harness.sendAudioChunk({
          transcriptPartial: "add task 'Hands-free voice works'",
          isFinal: true,
          rmsLevel: 0.58,
        });
        const completed = await turnDonePromise;

        const tasksAfterDirected = await cdp.evaluate<string[]>(
          `Array.from(document.querySelectorAll('#task-list .task-title')).map(e => e.textContent.trim())`,
        );

        screenshotPath = await saveScreenshot(cdp, "m2-02-hands-free-voice.png");

        const ambientIgnored =
          afterAmbientStatus.ignoredAmbientCount >= Math.max(1, beforeStatus.ignoredAmbientCount + 1);
        const zeroDomMutationOnAmbient =
          tasksAfterAmbient.length === tasksBefore.length &&
          tasksAfterAmbient.every((t, idx) => t === tasksBefore[idx]);
        const directedTaskAdded = tasksAfterDirected.includes("Hands-free voice works");

        passed =
          ambientIgnored &&
          zeroDomMutationOnAmbient &&
          completed.status === "completed" &&
          directedTaskAdded;

        details = {
          voiceMode: afterAmbientStatus.voiceMode,
          ignoredAmbientBefore: beforeStatus.ignoredAmbientCount,
          ignoredAmbientAfter: afterAmbientStatus.ignoredAmbientCount,
          zeroDomMutationOnAmbient,
          turnStatus: completed.status,
          directedTaskAdded,
          taskTitles: tasksAfterDirected,
        };
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      results.push({
        id: "m2_scenario_2_hands_free_ambient_vs_directed",
        name: "Hands-Free Ambient Rejection vs. Directed Voice Command",
        passed,
        durationMs: Math.round(performance.now() - t0),
        screenshotPath,
        details,
        error,
      });
    }

    // ------------------------------------------------------------------
    // Scenario 3: Live Mid-Flight Barge-In Steering
    // ------------------------------------------------------------------
    {
      const t0 = performance.now();
      let passed = false;
      let error: string | undefined;
      let details: Record<string, unknown> = {};
      let screenshotPath = "";
      try {
        await cdp.navigate(`${targetApps.url}/canvas`, 350);
        const snap = await harness.pushFrame();
        const beforeStatus = await getStreamStatus(DAEMON_HTTP_URL);

        const turn1StartedPromise = harness.waitForMessage("turn_started", undefined, 10000);
        await harness.submitInstruction("Click multi-step canvas shapes", { snapshot: snap });
        const turn1Started = await turn1StartedPromise;

        // Allow Turn 1 to enter its mid-flight wait/action loop
        await new Promise((r) => setTimeout(r, 90));

        const turn1DonePromise = harness.waitForTurnCompleted(turn1Started.turnId, 10000);
        const turn2DonePromise = harness.waitForMessage(
          "turn_completed",
          (m) => m.turnId !== turn1Started.turnId,
          15000,
        );

        harness.sendAudioChunk({
          transcriptPartial: "wait, stop that and open tasks and add task 'Pivoted live'",
          isFinal: true,
          rmsLevel: 0.72,
        });

        const [turn1Completed, turn2Completed] = await Promise.all([
          turn1DonePromise,
          turn2DonePromise,
        ]);

        // Brief settle so DOM reflects newly added task on /tasks
        await new Promise((r) => setTimeout(r, 200));

        const afterStatus = await getStreamStatus(DAEMON_HTTP_URL);
        const domCheck = await cdp.evaluate<{ url: string; titles: string[]; found: boolean }>(`(() => {
          const titles = Array.from(document.querySelectorAll('#task-list .task-title')).map(el => el.textContent.trim());
          return {
            url: window.location.href,
            titles,
            found: titles.includes('Pivoted live'),
          };
        })()`);

        screenshotPath = await saveScreenshot(cdp, "m2-03-barge-in-steering.png");

        const navigatedToTasks = domCheck.url.includes("/tasks");
        passed =
          turn1Completed.status === "aborted" &&
          afterStatus.bargeInCount >= Math.max(1, beforeStatus.bargeInCount + 1) &&
          turn2Completed.status === "completed" &&
          navigatedToTasks &&
          domCheck.found;

        details = {
          turn1Id: turn1Started.turnId,
          turn1Status: turn1Completed.status,
          turn2Id: turn2Completed.turnId,
          turn2Status: turn2Completed.status,
          bargeInBefore: beforeStatus.bargeInCount,
          bargeInAfter: afterStatus.bargeInCount,
          finalUrl: domCheck.url,
          navigatedToTasks,
          pivotedTaskFound: domCheck.found,
          taskTitles: domCheck.titles,
        };
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      results.push({
        id: "m2_scenario_3_live_barge_in_steering",
        name: "Live Mid-Flight Barge-In Steering",
        passed,
        durationMs: Math.round(performance.now() - t0),
        screenshotPath,
        details,
        error,
      });
    }

    // ------------------------------------------------------------------
    // Scenario 4: Vector Annotation Canvas & Progressive Checklist
    // ------------------------------------------------------------------
    {
      const t0 = performance.now();
      let passed = false;
      let error: string | undefined;
      let details: Record<string, unknown> = {};
      let screenshotPath = "";
      try {
        // Ensure a fresh, non-redacted, settled desktop frame of /tasks is displayed in the console viewport.
        // Push an initial frame plus 2 consecutive stationary frames so FrameStreamEngine transitions to UI Settled.
        await cdp.navigate(`${targetApps.url}/tasks`, 350);
        await harness.pushFrame();
        await new Promise((r) => setTimeout(r, 140));
        await harness.pushFrame();
        await new Promise((r) => setTimeout(r, 140));
        await harness.pushFrame();
        await new Promise((r) => setTimeout(r, 120));

        // Clear any leftover annotations, then emit circle, arrow, label, and checklist
        await fetch(`${DAEMON_HTTP_URL}/api/annotations`, { method: "DELETE" });

        const overlaysToEmit: OverlayAnnotation[] = [
          {
            id: "m2-circle",
            kind: "circle",
            x: 560,
            y: 250,
            width: 72,
            color: "#3B82F6",
            text: "Add Task Focus",
            dismissible: true,
          },
          {
            id: "m2-arrow",
            kind: "arrow",
            x: 340,
            y: 165,
            toX: 520,
            toY: 230,
            color: "#10B981",
            text: "Grounded Pointer",
            dismissible: true,
          },
          {
            id: "m2-label",
            kind: "label",
            x: 160,
            y: 96,
            text: "System 1 + 2 Live Overlay",
            color: "#F59E0B",
            backgroundColor: "#1E293B",
            dismissible: true,
          },
          {
            id: "m2-checklist",
            kind: "checklist",
            x: 820,
            y: 110,
            text: "M2 Checklist",
            color: "#3B82F6",
            dismissible: true,
            items: [
              { id: "step-1", text: "Frame-diff auto-settle verified", checked: true },
              { id: "step-2", text: "Hands-free & barge-in verified", checked: true },
              { id: "step-3", text: "Clear interactive overlays", checked: false },
            ],
          },
        ];

        for (const ann of overlaysToEmit) {
          const res = await fetch(`${DAEMON_HTTP_URL}/api/annotations`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(ann),
          });
          if (!res.ok) {
            throw new Error(`POST /api/annotations (${ann.kind}) returned HTTP ${res.status}`);
          }
        }

        // Open the Web Console UI in Chrome
        await cdp.navigate(`${DAEMON_HTTP_URL}/`, 700);

        type OverlayDomCheck = {
          wsConnected: boolean;
          viewportVisible: boolean;
          viewportNaturalWidth: number;
          hasTelemetryStrip: boolean;
          hasVoiceTestBar: boolean;
          telemetryFps: number;
          telemetryDiffText: string;
          telemetryUiSettledLabel: string;
          telemetryVoiceModeLabel: string;
          telemetryBargeInCount: number;
          telemetryIgnoredAmbientCount: number;
          circleCount: number;
          pulseRingCount: number;
          arrowCount: number;
          labelCount: number;
          checklistCount: number;
          checklistItemCount: number;
          checklistProgressText: string;
          checklistCloseBtnCount: number;
        };

        let check: OverlayDomCheck = {
          wsConnected: false,
          viewportVisible: false,
          viewportNaturalWidth: 0,
          hasTelemetryStrip: false,
          hasVoiceTestBar: false,
          telemetryFps: 0,
          telemetryDiffText: "",
          telemetryUiSettledLabel: "",
          telemetryVoiceModeLabel: "",
          telemetryBargeInCount: 0,
          telemetryIgnoredAmbientCount: 0,
          circleCount: 0,
          pulseRingCount: 0,
          arrowCount: 0,
          labelCount: 0,
          checklistCount: 0,
          checklistItemCount: 0,
          checklistProgressText: "",
          checklistCloseBtnCount: 0,
        };

        const checkDeadline = Date.now() + 5000;
        while (Date.now() < checkDeadline) {
          check = await cdp.evaluate<OverlayDomCheck>(`(() => {
            const img = document.getElementById('viewport-image');
            const fpsRaw = parseFloat(document.getElementById('stream-fps-value')?.textContent?.trim() || '0');
            const bargeRaw = parseInt(document.getElementById('barge-in-count')?.textContent?.trim() || '0', 10);
            const ambientRaw = parseInt(document.getElementById('ignored-ambient-count')?.textContent?.trim() || '0', 10);
            return {
              wsConnected: document.getElementById('conn-dot')?.classList.contains('connected') || false,
              viewportVisible: Boolean(img && !img.classList.contains('hidden')),
              viewportNaturalWidth: img ? img.naturalWidth : 0,
              hasTelemetryStrip: Boolean(document.getElementById('stream-telemetry-strip')),
              hasVoiceTestBar: Boolean(document.getElementById('voice-test-bar')),
              telemetryFps: Number.isFinite(fpsRaw) ? fpsRaw : 0,
              telemetryDiffText: document.getElementById('stream-diff-value')?.textContent?.trim() || '',
              telemetryUiSettledLabel: document.getElementById('ui-settled-label')?.textContent?.trim() || '',
              telemetryVoiceModeLabel: document.getElementById('voice-mode-label')?.textContent?.trim() || '',
              telemetryBargeInCount: Number.isFinite(bargeRaw) ? bargeRaw : 0,
              telemetryIgnoredAmbientCount: Number.isFinite(ambientRaw) ? ambientRaw : 0,
              circleCount: document.querySelectorAll('#annotations-svg-layer [data-annotation-kind="circle"]').length,
              pulseRingCount: document.querySelectorAll('#annotations-svg-layer .annotation-pulse-ring').length,
              arrowCount: document.querySelectorAll('#annotations-svg-layer [data-annotation-kind="arrow"] line[marker-end]').length,
              labelCount: document.querySelectorAll('#html-overlay [data-annotation-kind="label"]').length,
              checklistCount: document.querySelectorAll('#html-overlay [data-annotation-kind="checklist"]').length,
              checklistItemCount: document.querySelectorAll('#html-overlay [data-annotation-kind="checklist"] .checklist-item').length,
              checklistProgressText: document.querySelector('#html-overlay .checklist-progress-badge')?.textContent?.trim() || '',
              checklistCloseBtnCount: document.querySelectorAll('#html-overlay [data-annotation-kind="checklist"] .dismiss-x').length,
            };
          })()`);

          if (
            check.wsConnected &&
            check.viewportVisible &&
            check.viewportNaturalWidth > 0 &&
            check.telemetryFps > 0 &&
            check.telemetryUiSettledLabel === "UI Settled" &&
            check.telemetryBargeInCount >= 1 &&
            check.telemetryIgnoredAmbientCount >= 1 &&
            check.circleCount >= 1 &&
            check.arrowCount >= 1 &&
            check.labelCount >= 1 &&
            check.checklistCount >= 1
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }

        // Capture proof screenshot of all overlays over live viewport!
        screenshotPath = await saveScreenshot(cdp, "m2-web-console-overlays.png");

        // Click the checklist close button first, then clear remaining overlays
        await cdp.evaluate(`(() => {
          const btn = document.querySelector('#html-overlay [data-annotation-kind="checklist"] .dismiss-x');
          if (btn) btn.click();
        })()`);
        await new Promise((r) => setTimeout(r, 180));

        const afterChecklistDismiss = await cdp.evaluate<number>(
          `document.querySelectorAll('#html-overlay [data-annotation-kind="checklist"]').length`,
        );

        // Send clear_annotation (all) via harness and also verify DOM clears to 0
        harness.clearAnnotation();

        let remainingDomOverlays = -1;
        let remainingRestOverlays = -1;
        const clearDeadline = Date.now() + 2500;
        while (Date.now() < clearDeadline) {
          await new Promise((r) => setTimeout(r, 100));
          remainingDomOverlays = await cdp.evaluate<number>(
            `document.querySelectorAll('#annotations-svg-layer [data-annotation-id], #html-overlay [data-annotation-id]').length`,
          );
          const annRes = await fetch(`${DAEMON_HTTP_URL}/api/annotations`);
          if (annRes.ok) {
            const annJson = (await annRes.json()) as { annotations?: unknown[] } | unknown[];
            const list = Array.isArray(annJson) ? annJson : annJson.annotations ?? [];
            remainingRestOverlays = list.length;
          }
          if (remainingDomOverlays === 0 && remainingRestOverlays === 0) {
            break;
          }
        }

        passed =
          check.wsConnected &&
          check.viewportVisible &&
          check.viewportNaturalWidth > 0 &&
          check.hasTelemetryStrip &&
          check.hasVoiceTestBar &&
          check.telemetryFps > 0 &&
          check.telemetryUiSettledLabel === "UI Settled" &&
          check.telemetryBargeInCount >= 1 &&
          check.telemetryIgnoredAmbientCount >= 1 &&
          check.circleCount >= 1 &&
          check.pulseRingCount >= 1 &&
          check.arrowCount >= 1 &&
          check.labelCount >= 1 &&
          check.checklistCount >= 1 &&
          check.checklistItemCount === 3 &&
          check.checklistCloseBtnCount >= 1 &&
          afterChecklistDismiss === 0 &&
          remainingDomOverlays === 0 &&
          remainingRestOverlays === 0;

        details = {
          ...check,
          afterChecklistDismiss,
          remainingDomOverlays,
          remainingRestOverlays,
        };
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      results.push({
        id: "m2_scenario_4_vector_annotations_and_checklist",
        name: "Vector Annotation Canvas & Progressive Checklist",
        passed,
        durationMs: Math.round(performance.now() - t0),
        screenshotPath,
        details,
        error,
      });
    }

    // ------------------------------------------------------------------
    // Scenario 5: Speculative Partial-Voice Prep & Claude CLI Worker Status
    // ------------------------------------------------------------------
    {
      const t0 = performance.now();
      let passed = false;
      let error: string | undefined;
      let details: Record<string, unknown> = {};
      let screenshotPath = "";
      try {
        const beforeStatus = await getStreamStatus(DAEMON_HTTP_URL);

        harness.sendAudioChunk({
          transcriptPartial: "open mail and compose...",
          isFinal: false,
          rmsLevel: 0.3,
        });

        let afterStatus = beforeStatus;
        const prepDeadline = Date.now() + 2500;
        while (Date.now() < prepDeadline) {
          await new Promise((r) => setTimeout(r, 100));
          afterStatus = await getStreamStatus(DAEMON_HTTP_URL);
          if (afterStatus.speculativePrepCount >= Math.max(1, beforeStatus.speculativePrepCount + 1)) {
            break;
          }
        }

        const cliRes = await fetch(`${DAEMON_HTTP_URL}/api/worker/claude-cli`);
        const cliStatusCode = cliRes.status;
        const cliBody = (await cliRes.json()) as {
          ok?: boolean;
          available?: boolean;
          binaryPath?: string | null;
          subscriptionMode?: boolean;
          complianceNote?: string;
        };

        // Ensure Web Console reflects live status & Claude CLI badge
        await new Promise((r) => setTimeout(r, 250));
        screenshotPath = await saveScreenshot(cdp, "m2-05-voice-prep-and-worker.png");

        const prepRecorded =
          afterStatus.speculativePrepCount >= Math.max(1, beforeStatus.speculativePrepCount + 1);
        const cliValid =
          cliStatusCode === 200 &&
          cliBody.ok === true &&
          typeof cliBody.complianceNote === "string" &&
          cliBody.complianceNote.trim().length > 0;

        passed = prepRecorded && cliValid;
        details = {
          speculativePrepBefore: beforeStatus.speculativePrepCount,
          speculativePrepAfter: afterStatus.speculativePrepCount,
          claudeCliHttpStatus: cliStatusCode,
          claudeCliOk: cliBody.ok,
          claudeCliAvailable: cliBody.available,
          claudeCliComplianceNote: cliBody.complianceNote,
        };
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      results.push({
        id: "m2_scenario_5_speculative_prep_and_claude_cli",
        name: "Speculative Partial-Voice Prep & Claude CLI Worker Status",
        passed,
        durationMs: Math.round(performance.now() - t0),
        screenshotPath,
        details,
        error,
      });
    }
  } finally {
    harness.stopStreaming();
    await harness.close().catch(() => {});
    await cdp.close().catch(() => {});
    await stopChromeProcess(chromeProc);
    await targetApps.close().catch(() => {});
    if (daemonInstance) {
      await daemonInstance.close().catch(() => {});
    }
    await removeDirWithRetry(userDataDir);
  }

  const passedCount = results.filter((r) => r.passed).length;
  const report = {
    milestone: "M2",
    startedAt: suiteStartedAt,
    completedAt: new Date().toISOString(),
    daemonMode,
    daemonUrl: DAEMON_HTTP_URL,
    totalScenarios: results.length,
    passedCount,
    failedCount: results.length - passedCount,
    allPassed: passedCount === results.length,
    scenarios: results,
  };

  const reportPath = path.join(OUTPUT_DIR, "m2-report.json");
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

  console.log(`\n=== OpenSkydive M2 Dogfood Report (${daemonMode} daemon) ===`);
  for (const s of results) {
    console.log(
      `[${s.passed ? "PASS" : "FAIL"}] ${s.name} (${s.durationMs}ms)${s.error ? ` — ${s.error}` : ""}`,
    );
  }
  console.log(`Summary: ${passedCount}/${results.length} scenarios passed.`);
  console.log(`Report saved to: ${reportPath}`);

  if (!report.allPassed) {
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error("M2 Dogfood runner failed:", err);
  process.exitCode = 1;
});
