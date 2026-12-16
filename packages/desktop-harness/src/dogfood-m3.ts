import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  createDaemonServer,
  loadConfigFromEnv,
  type DaemonServerInstance,
} from "@openskydive/daemon";
import type { CompiledMacro } from "@openskydive/protocol";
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

interface LocalStatusNormalized {
  raw: Record<string, unknown>;
  mlxHealthy: boolean;
  localModelsEnabled: boolean;
  backend: string;
  loadedModels: string[];
  memoryPressure: string;
  localHitsCount: number;
  escalationsCount: number;
  macroHitsCount: number;
}

interface SidecarHealthNormalized {
  raw: Record<string, unknown>;
  ok: boolean;
  backend: string;
  loadedModels: string[];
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

async function stopChildProcess(proc: ChildProcess): Promise<void> {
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

async function launchMlxSidecar(): Promise<{
  proc: ChildProcess;
  port: number;
  url: string;
}> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const scriptPath = path.resolve(currentDir, "../../../local-mlx-sidecar/server.py");
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Python MLX sidecar not found at ${scriptPath}`);
  }

  const pythonBin = process.env.PYTHON_BIN ?? "python3";
  const proc = spawn(pythonBin, [scriptPath, "--port", "0"], {
    env: { ...process.env, PYTHONUNBUFFERED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stderrChunks: string[] = [];
  let stdoutBuffer = "";

  const port = await new Promise<number>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, foundPort?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        reject(err);
      } else if (foundPort !== undefined) {
        resolve(foundPort);
      }
    };

    const timer = setTimeout(() => {
      finish(
        new Error(
          `Timed out waiting for OPENSKYDIVE_MLX_READY from ${scriptPath}. stderr: ${stderrChunks.join("")}`,
        ),
      );
    }, 15000);

    proc.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuffer += chunk.toString("utf8");
      const match = stdoutBuffer.match(/OPENSKYDIVE_MLX_READY\s+port=(\d+)/);
      if (match) {
        const parsed = Number.parseInt(match[1], 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          finish(undefined, parsed);
        }
      }
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"));
    });

    proc.once("error", (err) => {
      finish(new Error(`Failed to spawn Python MLX sidecar: ${err.message}`));
    });

    proc.once("exit", (code, signal) => {
      finish(
        new Error(
          `Python MLX sidecar exited before ready (code=${code}, signal=${signal}). stderr: ${stderrChunks.join("")}`,
        ),
      );
    });
  });

  const url = `http://127.0.0.1:${port}`;
  const healthDeadline = Date.now() + 5000;
  while (Date.now() < healthDeadline) {
    if (await httpCheck(`${url}/health`)) {
      return { proc, port, url };
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  await stopChildProcess(proc);
  throw new Error(`Python MLX sidecar bound port ${port} but /health did not respond`);
}

async function launchChrome(cdpPort: number): Promise<{ proc: ChildProcess; userDataDir: string }> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openskydive-chrome-m3-"));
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

  await stopChildProcess(proc);
  await removeDirWithRetry(userDataDir);
  throw new Error(`Chrome failed to open CDP port ${cdpPort} within 15s`);
}

async function saveScreenshot(cdp: CdpClient, filename: string): Promise<string> {
  const shot = await cdp.captureScreenshot("png");
  const fullPath = path.join(OUTPUT_DIR, filename);
  fs.writeFileSync(fullPath, Buffer.from(shot.imageBase64, "base64"));
  return fullPath;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

async function getLocalStatus(baseUrl: string): Promise<LocalStatusNormalized> {
  const res = await fetch(`${baseUrl}/api/local/status`);
  if (!res.ok) {
    throw new Error(`GET /api/local/status returned HTTP ${res.status}`);
  }
  const raw = (await res.json()) as Record<string, unknown>;
  const sidecar =
    raw.sidecar && typeof raw.sidecar === "object"
      ? (raw.sidecar as Record<string, unknown>)
      : raw.mlxHealth && typeof raw.mlxHealth === "object"
        ? (raw.mlxHealth as Record<string, unknown>)
        : null;
  const metrics =
    raw.metrics && typeof raw.metrics === "object"
      ? (raw.metrics as Record<string, unknown>)
      : null;

  const num = (...vals: unknown[]): number => {
    for (const v of vals) {
      if (typeof v === "number" && Number.isFinite(v)) return v;
    }
    return 0;
  };

  const bool = (fallback: boolean, ...vals: unknown[]): boolean => {
    for (const v of vals) {
      if (typeof v === "boolean") return v;
    }
    return fallback;
  };

  const str = (fallback: string, ...vals: unknown[]): string => {
    for (const v of vals) {
      if (typeof v === "string" && v.trim().length > 0) return v.trim();
    }
    return fallback;
  };

  return {
    raw,
    mlxHealthy: bool(false, raw.mlxHealthy, raw.sidecarHealthy, raw.online, sidecar?.healthy, sidecar?.ok),
    localModelsEnabled: bool(false, raw.localModelsEnabled),
    backend: str("offline", raw.mlxBackend, raw.backend, sidecar?.backend, sidecar?.runtime),
    loadedModels: asStringArray(
      raw.mlxLoadedModels ?? raw.loadedModels ?? sidecar?.loadedModels ?? sidecar?.loaded_models,
    ),
    memoryPressure: str("normal", raw.memoryPressure, sidecar?.memoryPressure),
    localHitsCount: num(raw.localHitsCount, raw.localHits, metrics?.localHitsCount, metrics?.localHits),
    escalationsCount: num(
      raw.escalationsCount,
      raw.cloudEscalationsCount,
      raw.escalations,
      metrics?.escalationsCount,
      metrics?.cloudEscalationsCount,
    ),
    macroHitsCount: num(raw.macroHitsCount, raw.macroHits, metrics?.macroHitsCount, metrics?.macroHits),
  };
}

async function getSidecarHealth(mlxUrl: string): Promise<SidecarHealthNormalized> {
  const res = await fetch(`${mlxUrl}/health`);
  if (!res.ok) {
    throw new Error(`GET ${mlxUrl}/health returned HTTP ${res.status}`);
  }
  const raw = (await res.json()) as Record<string, unknown>;
  return {
    raw,
    ok: raw.ok !== false && raw.status !== "error" && raw.status !== "unhealthy",
    backend: typeof raw.backend === "string" ? raw.backend : "mlx",
    loadedModels: asStringArray(raw.loadedModels ?? raw.loaded_models ?? raw.models),
  };
}

async function getMacros(baseUrl: string): Promise<CompiledMacro[]> {
  const res = await fetch(`${baseUrl}/api/macros`);
  if (!res.ok) {
    throw new Error(`GET /api/macros returned HTTP ${res.status}`);
  }
  const raw = (await res.json()) as CompiledMacro[] | { macros?: CompiledMacro[] };
  if (Array.isArray(raw)) return raw;
  return Array.isArray(raw.macros) ? raw.macros : [];
}

async function run(): Promise<void> {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const targetApps = await startTargetAppsServer(0);
  const mlxSidecar = await launchMlxSidecar();
  const cdpPort = await getFreePort();
  let daemonInstance: DaemonServerInstance | null = null;
  let daemonMode: "external" | "in-process" = "external";

  const daemonAlreadyRunning = await checkExternalDaemonHealth(DAEMON_HTTP_URL);
  if (!daemonAlreadyRunning) {
    daemonMode = "in-process";
    daemonInstance = await createDaemonServer({
      port: DAEMON_PORT,
      config: loadConfigFromEnv(process.env, {
        port: DAEMON_PORT,
        localModelsEnabled: true,
        secrets: {
          LOCAL_MLX_URL: mlxSidecar.url,
        },
      }),
    });
  }

  // Ensure daemon config points to our live Python MLX sidecar with localModelsEnabled: true
  const cfgRes = await fetch(`${DAEMON_HTTP_URL}/api/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      localModelsEnabled: true,
      LOCAL_MLX_URL: mlxSidecar.url,
    }),
  });
  if (!cfgRes.ok) {
    throw new Error(`POST /api/config returned HTTP ${cfgRes.status}`);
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
    // Scenario 1: Local MLX Sidecar System 1 & System 2 Live Execution
    // ------------------------------------------------------------------
    {
      const t0 = performance.now();
      let passed = false;
      let error: string | undefined;
      let details: Record<string, unknown> = {};
      let screenshotPath = "";
      try {
        const beforeStatus = await getLocalStatus(DAEMON_HTTP_URL);
        if (!beforeStatus.mlxHealthy) {
          throw new Error(`Expected mlxHealthy=true, got ${JSON.stringify(beforeStatus.raw)}`);
        }
        if (!beforeStatus.localModelsEnabled) {
          throw new Error("Expected localModelsEnabled=true before Scenario 1");
        }

        await cdp.navigate(`${targetApps.url}/tasks`, 350);
        const snap = await harness.pushFrame();

        const turnDonePromise = harness.waitForTurnCompleted(undefined, 15000);
        await harness.submitInstruction("Add task 'Built with Local MLX'", { snapshot: snap });
        const completed = await turnDonePromise;

        await new Promise((r) => setTimeout(r, 200));
        const taskTitles = await cdp.evaluate<string[]>(
          `Array.from(document.querySelectorAll('#task-list .task-title')).map(el => el.textContent.trim())`,
        );
        const afterStatus = await getLocalStatus(DAEMON_HTTP_URL);
        screenshotPath = await saveScreenshot(cdp, "m3-01-local-mlx-execution.png");

        const taskAdded = taskTitles.includes("Built with Local MLX");
        const localHitRecorded = afterStatus.localHitsCount >= Math.max(1, beforeStatus.localHitsCount + 1);

        passed =
          beforeStatus.mlxHealthy &&
          beforeStatus.localModelsEnabled &&
          completed.status === "completed" &&
          taskAdded &&
          localHitRecorded;

        details = {
          mlxUrl: mlxSidecar.url,
          mlxHealthy: beforeStatus.mlxHealthy,
          localModelsEnabled: beforeStatus.localModelsEnabled,
          backend: afterStatus.backend,
          loadedModels: afterStatus.loadedModels,
          localHitsBefore: beforeStatus.localHitsCount,
          localHitsAfter: afterStatus.localHitsCount,
          turnStatus: completed.status,
          taskAdded,
          taskTitles,
        };
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      results.push({
        id: "m3_scenario_1_local_mlx_live_execution",
        name: "Local MLX Sidecar System 1 & System 2 Live Execution",
        passed,
        durationMs: Math.round(performance.now() - t0),
        screenshotPath,
        details,
        error,
      });
    }

    // ------------------------------------------------------------------
    // Scenario 2: Confidence-Gated Local -> Cloud Escalation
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
        const beforeStatus = await getLocalStatus(DAEMON_HTTP_URL);

        const turnDonePromise = harness.waitForTurnCompleted(undefined, 15000);
        await harness.submitInstruction(
          "Resolve the complex ambiguous multi-hop workflow on the hidden widget",
          {
            snapshot: snap,
          },
        );
        const completed = await turnDonePromise;

        const afterStatus = await getLocalStatus(DAEMON_HTTP_URL);
        screenshotPath = await saveScreenshot(cdp, "m3-02-confidence-escalation.png");

        const escalated =
          afterStatus.escalationsCount >= Math.max(1, beforeStatus.escalationsCount + 1);

        passed = escalated;
        details = {
          escalationsBefore: beforeStatus.escalationsCount,
          escalationsAfter: afterStatus.escalationsCount,
          turnStatus: completed.status,
          turnSummary: completed.summary,
          lastEscalationReason: afterStatus.raw.lastEscalationReason ?? null,
        };
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      results.push({
        id: "m3_scenario_2_confidence_gated_escalation",
        name: "Confidence-Gated Local -> Cloud Escalation",
        passed,
        durationMs: Math.round(performance.now() - t0),
        screenshotPath,
        details,
        error,
      });
    }

    // ------------------------------------------------------------------
    // Scenario 3: Memory-Pressure Auto-Unload & Seamless Fallback
    // ------------------------------------------------------------------
    {
      const t0 = performance.now();
      let passed = false;
      let error: string | undefined;
      let details: Record<string, unknown> = {};
      let screenshotPath = "";
      try {
        // Trigger critical memory pressure
        const criticalRes = await fetch(`${DAEMON_HTTP_URL}/api/local/memory-pressure`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ level: "critical", freeRamMb: 256 }),
        });
        if (!criticalRes.ok) {
          throw new Error(`POST /api/local/memory-pressure (critical) returned HTTP ${criticalRes.status}`);
        }

        const sidecarCritical = await getSidecarHealth(mlxSidecar.url);
        const daemonCritical = await getLocalStatus(DAEMON_HTTP_URL);

        // Execute task while local MLX is unloaded to prove seamless fallback
        await cdp.navigate(`${targetApps.url}/tasks`, 350);
        const snap = await harness.pushFrame();

        const turnDonePromise = harness.waitForTurnCompleted(undefined, 15000);
        await harness.submitInstruction("Add task 'Survived memory pressure'", { snapshot: snap });
        const completed = await turnDonePromise;

        await new Promise((r) => setTimeout(r, 200));
        const taskTitles = await cdp.evaluate<string[]>(
          `Array.from(document.querySelectorAll('#task-list .task-title')).map(el => el.textContent.trim())`,
        );

        // Restore normal memory pressure and verify reload
        const normalRes = await fetch(`${DAEMON_HTTP_URL}/api/local/memory-pressure`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ level: "normal", freeRamMb: 8192 }),
        });
        if (!normalRes.ok) {
          throw new Error(`POST /api/local/memory-pressure (normal) returned HTTP ${normalRes.status}`);
        }

        const sidecarRecovered = await getSidecarHealth(mlxSidecar.url);
        const daemonRecovered = await getLocalStatus(DAEMON_HTTP_URL);

        screenshotPath = await saveScreenshot(cdp, "m3-03-memory-pressure-fallback.png");

        const unloadedOnCritical = sidecarCritical.loadedModels.length === 0;
        const disabledOnCritical = daemonCritical.localModelsEnabled === false;
        const fallbackTaskAdded = taskTitles.includes("Survived memory pressure");
        const reloadedOnNormal = sidecarRecovered.loadedModels.length > 0;
        const reenabledOnNormal = daemonRecovered.localModelsEnabled === true;

        passed =
          unloadedOnCritical &&
          disabledOnCritical &&
          completed.status === "completed" &&
          fallbackTaskAdded &&
          reloadedOnNormal &&
          reenabledOnNormal;

        details = {
          sidecarCriticalLoadedModels: sidecarCritical.loadedModels,
          daemonCriticalLocalModelsEnabled: daemonCritical.localModelsEnabled,
          fallbackTurnStatus: completed.status,
          fallbackTaskAdded,
          sidecarRecoveredLoadedModels: sidecarRecovered.loadedModels,
          daemonRecoveredLocalModelsEnabled: daemonRecovered.localModelsEnabled,
        };
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      results.push({
        id: "m3_scenario_3_memory_pressure_fallback",
        name: "Memory-Pressure Auto-Unload & Seamless Fallback",
        passed,
        durationMs: Math.round(performance.now() - t0),
        screenshotPath,
        details,
        error,
      });
    }

    // ------------------------------------------------------------------
    // Scenario 4: Trajectory-to-Macro Compilation & <50ms Replay + Safety
    // ------------------------------------------------------------------
    {
      const t0 = performance.now();
      let passed = false;
      let error: string | undefined;
      let details: Record<string, unknown> = {};
      let screenshotPath = "";
      try {
        // 4a. Run safe instruction on /tasks, compile into macro, replay with <50ms & $0 cost
        await cdp.navigate(`${targetApps.url}/tasks`, 350);
        const snap1 = await harness.pushFrame();

        const trainDonePromise = harness.waitForTurnCompleted(undefined, 15000);
        await harness.submitInstruction("Add task 'Compiled Macro Run'", { snapshot: snap1 });
        const trainCompleted = await trainDonePromise;
        if (trainCompleted.status !== "completed") {
          throw new Error(`Macro training turn failed with status=${trainCompleted.status}`);
        }

        // Compile via POST /api/macros/compile if not already auto-compiled
        let macrosAfterCompile = await getMacros(DAEMON_HTTP_URL);
        let safeMacro = macrosAfterCompile.find((m) =>
          m.triggerPhrases.some((p) => p.toLowerCase().includes("compiled macro run")),
        );
        if (!safeMacro) {
          const compileRes = await fetch(`${DAEMON_HTTP_URL}/api/macros/compile`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Add Compiled Macro Run" }),
          });
          if (!compileRes.ok) {
            throw new Error(`POST /api/macros/compile (safe) returned HTTP ${compileRes.status}`);
          }
          macrosAfterCompile = await getMacros(DAEMON_HTTP_URL);
          safeMacro = macrosAfterCompile.find((m) =>
            m.triggerPhrases.some((p) => p.toLowerCase().includes("compiled macro run")),
          );
        }
        if (!safeMacro) {
          throw new Error("Compiled safe macro was not found in GET /api/macros");
        }

        await new Promise((r) => setTimeout(r, 150));
        const taskCountBeforeReplay = await cdp.evaluate<number>(
          `document.querySelectorAll('#task-list .task-title').length`,
        );
        const statusBeforeReplay = await getLocalStatus(DAEMON_HTTP_URL);
        const telemetryBeforeReplay = harness.telemetryLog.length;

        const snapReplay = await harness.pushFrame();
        const dispatchStart = performance.now();
        const macroDispatchPromise = harness.waitForMessage(
          "execute_actions",
          (m) => m.tier === "macro_compiled",
          10000,
        );
        const replayDonePromise = harness.waitForTurnCompleted(undefined, 15000);
        await harness.submitInstruction("Add task 'Compiled Macro Run'", { snapshot: snapReplay });
        await macroDispatchPromise;
        const dispatchLatencyMs = Number((performance.now() - dispatchStart).toFixed(2));
        const replayCompleted = await replayDonePromise;

        await new Promise((r) => setTimeout(r, 200));
        const taskCountAfterReplay = await cdp.evaluate<number>(
          `document.querySelectorAll('#task-list .task-title').length`,
        );
        const statusAfterReplay = await getLocalStatus(DAEMON_HTTP_URL);
        const replaySteps = harness.telemetryLog.slice(telemetryBeforeReplay);
        const macroSteps = replaySteps.filter((s) => s.tier === "macro_compiled");

        const macroTierHit = macroSteps.length > 0;
        const zeroCost = macroSteps.length > 0 && macroSteps.every((s) => s.costUsdEstimate === 0);
        const under50ms = dispatchLatencyMs < 50;
        const macroHitsIncremented =
          statusAfterReplay.macroHitsCount >= Math.max(1, statusBeforeReplay.macroHitsCount + 1);
        const domTaskIncremented = taskCountAfterReplay > taskCountBeforeReplay;

        // 4b. Compile a destructive macro on /mail ("Delete All Drafts") and verify replay STILL requires confirmation
        await cdp.navigate(`${targetApps.url}/mail`, 350);
        const mailSnap = await harness.pushFrame();
        const deleteDraftsNode = mailSnap.axNodes.find((n) =>
          /delete\s+all\s+drafts/i.test(n.title),
        );
        if (!deleteDraftsNode) {
          throw new Error("Could not find 'Delete All Drafts' AX node on /mail");
        }

        const draftsCountBefore = await cdp.evaluate<number>(
          `document.querySelectorAll('#drafts-list [data-draft-id]').length`,
        );

        const destructiveTrigger = "Purge all mail drafts now";
        const compileDestructiveRes = await fetch(`${DAEMON_HTTP_URL}/api/macros/compile`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "Delete All Drafts Macro",
            triggerPhrases: [destructiveTrigger],
            appBundleId: mailSnap.activeAppBundleId,
            steps: [
              {
                type: "click",
                x: Math.round(deleteDraftsNode.bounds.x + deleteDraftsNode.bounds.width / 2),
                y: Math.round(deleteDraftsNode.bounds.y + deleteDraftsNode.bounds.height / 2),
                button: "left",
                clicks: 1,
                axNodeId: deleteDraftsNode.id,
                label: "Delete All Drafts",
              },
            ],
          }),
        });
        if (!compileDestructiveRes.ok) {
          throw new Error(
            `POST /api/macros/compile (destructive) returned HTTP ${compileDestructiveRes.status}`,
          );
        }

        const replayConfPromise = harness.waitForConfirmation(12000);
        const replayMailTurnPromise = harness.waitForTurnCompleted(undefined, 15000);
        await harness.submitInstruction(destructiveTrigger, { snapshot: mailSnap });

        const replayConf = await replayConfPromise;
        const destructivePausedForConfirm =
          Boolean(replayConf.confirmationId) &&
          replayConf.safety.requiresConfirmation === true;

        // Deny destructive replay and verify drafts were NOT deleted
        await harness.sendConfirmationResponse(replayConf.confirmationId, false);
        await replayMailTurnPromise;

        const draftsCountAfterDeny = await cdp.evaluate<number>(
          `document.querySelectorAll('#drafts-list [data-draft-id]').length`,
        );
        const draftsPreservedAfterDeny = draftsCountAfterDeny === draftsCountBefore;

        screenshotPath = await saveScreenshot(cdp, "m3-04-macro-replay-and-safety.png");

        passed =
          replayCompleted.status === "completed" &&
          macroTierHit &&
          zeroCost &&
          under50ms &&
          macroHitsIncremented &&
          domTaskIncremented &&
          destructivePausedForConfirm &&
          draftsPreservedAfterDeny;

        details = {
          safeMacroId: safeMacro.id,
          macroTierHit,
          zeroCost,
          dispatchLatencyMs,
          under50ms,
          macroHitsBefore: statusBeforeReplay.macroHitsCount,
          macroHitsAfter: statusAfterReplay.macroHitsCount,
          taskCountBeforeReplay,
          taskCountAfterReplay,
          destructiveMacroConfirmationCategory: replayConf.safety.category,
          destructivePausedForConfirm,
          draftsCountBefore,
          draftsCountAfterDeny,
          draftsPreservedAfterDeny,
        };
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      results.push({
        id: "m3_scenario_4_macro_compile_replay_and_safety",
        name: "Trajectory-to-Macro Compilation, <50ms Replay & Destructive Safety Gate",
        passed,
        durationMs: Math.round(performance.now() - t0),
        screenshotPath,
        details,
        error,
      });
    }

    // ------------------------------------------------------------------
    // Scenario 5: Web Console M3 Live Check (Local & Macros Tab)
    // ------------------------------------------------------------------
    {
      const t0 = performance.now();
      let passed = false;
      let error: string | undefined;
      let details: Record<string, unknown> = {};
      let screenshotPath = "";
      try {
        // Clear leftover overlays and push settled frames of /tasks so console viewport is unobstructed
        await fetch(`${DAEMON_HTTP_URL}/api/annotations`, { method: "DELETE" });
        await cdp.navigate(`${targetApps.url}/tasks`, 350);
        await harness.pushFrame();
        await new Promise((r) => setTimeout(r, 120));
        await harness.pushFrame();
        await new Promise((r) => setTimeout(r, 120));
        await harness.pushFrame();

        // Open Web Console UI in Chrome
        await cdp.navigate(`${DAEMON_HTTP_URL}/`, 700);

        // Switch Right Rail tab to Local & Macros
        await cdp.evaluate(`(() => {
          const tab = document.querySelector('.rail-tab[data-tab="local-macros"]');
          if (tab) tab.click();
        })()`);

        type ConsoleM3DomCheck = {
          wsConnected: boolean;
          viewportVisible: boolean;
          viewportNaturalWidth: number;
          localTabActive: boolean;
          sidecarStatusText: string;
          backendText: string;
          memoryPressureText: string;
          loadedModelChipCount: number;
          localHits: number;
          cloudEscalations: number;
          macroHits: number;
          macroItemCount: number;
          hasCompileButton: boolean;
        };

        let check: ConsoleM3DomCheck = {
          wsConnected: false,
          viewportVisible: false,
          viewportNaturalWidth: 0,
          localTabActive: false,
          sidecarStatusText: "",
          backendText: "",
          memoryPressureText: "",
          loadedModelChipCount: 0,
          localHits: 0,
          cloudEscalations: 0,
          macroHits: 0,
          macroItemCount: 0,
          hasCompileButton: false,
        };

        const checkDeadline = Date.now() + 6000;
        while (Date.now() < checkDeadline) {
          check = await cdp.evaluate<ConsoleM3DomCheck>(`(() => {
            const img = document.getElementById('viewport-image');
            const panel = document.getElementById('panel-local-macros');
            const localHits = parseInt(document.getElementById('local-hits-count')?.textContent?.trim() || '0', 10);
            const escalations = parseInt(document.getElementById('local-escalations-count')?.textContent?.trim() || '0', 10);
            const macroHits = parseInt(document.getElementById('local-macro-hits-count')?.textContent?.trim() || '0', 10);
            return {
              wsConnected: document.getElementById('conn-dot')?.classList.contains('connected') || false,
              viewportVisible: Boolean(img && !img.classList.contains('hidden')),
              viewportNaturalWidth: img ? img.naturalWidth : 0,
              localTabActive: Boolean(panel && panel.classList.contains('active')),
              sidecarStatusText: document.getElementById('local-sidecar-badge')?.textContent?.trim() || '',
              backendText: document.getElementById('local-backend-value')?.textContent?.trim() || '',
              memoryPressureText: document.getElementById('local-memory-badge')?.textContent?.trim() || '',
              loadedModelChipCount: document.querySelectorAll('#local-loaded-models .model-chip:not(.model-chip-empty)').length,
              localHits: Number.isFinite(localHits) ? localHits : 0,
              cloudEscalations: Number.isFinite(escalations) ? escalations : 0,
              macroHits: Number.isFinite(macroHits) ? macroHits : 0,
              macroItemCount: document.querySelectorAll('#macros-list .macro-item').length,
              hasCompileButton: Boolean(document.getElementById('compile-last-run-btn')),
            };
          })()`);

          if (
            check.wsConnected &&
            check.viewportVisible &&
            check.viewportNaturalWidth > 0 &&
            check.localTabActive &&
            check.sidecarStatusText === "Online" &&
            check.loadedModelChipCount >= 1 &&
            check.localHits >= 1 &&
            check.cloudEscalations >= 1 &&
            check.macroHits >= 1 &&
            check.macroItemCount >= 1
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }

        screenshotPath = await saveScreenshot(cdp, "m3-web-console-local-macros.png");

        passed =
          check.wsConnected &&
          check.viewportVisible &&
          check.viewportNaturalWidth > 0 &&
          check.localTabActive &&
          check.sidecarStatusText === "Online" &&
          check.loadedModelChipCount >= 1 &&
          check.localHits >= 1 &&
          check.cloudEscalations >= 1 &&
          check.macroHits >= 1 &&
          check.macroItemCount >= 1 &&
          check.hasCompileButton;

        details = { ...check };
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      results.push({
        id: "m3_scenario_5_web_console_local_macros",
        name: "Web Console M3 Live Check (Local & Macros Tab)",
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
    await stopChildProcess(chromeProc);
    await stopChildProcess(mlxSidecar.proc);
    await targetApps.close().catch(() => {});
    if (daemonInstance) {
      await daemonInstance.close().catch(() => {});
    }
    await removeDirWithRetry(userDataDir);
  }

  const passedCount = results.filter((r) => r.passed).length;
  const report = {
    milestone: "M3",
    startedAt: suiteStartedAt,
    completedAt: new Date().toISOString(),
    daemonMode,
    daemonUrl: DAEMON_HTTP_URL,
    mlxSidecarUrl: mlxSidecar.url,
    totalScenarios: results.length,
    passedCount,
    failedCount: results.length - passedCount,
    allPassed: passedCount === results.length,
    scenarios: results,
  };

  const reportPath = path.join(OUTPUT_DIR, "m3-report.json");
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

  console.log(`\n=== OpenSkydive M3 Dogfood Report (${daemonMode} daemon) ===`);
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
  console.error("M3 Dogfood runner failed:", err);
  process.exitCode = 1;
});
